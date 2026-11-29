import { appendPluginRecord } from '@deepseek-ai/dsh-session';
import { z } from 'zod';
import { registerSlashCommands } from './commands/slash.js';
import { Config, resolveConfig } from './config.js';
import { StallWatchdog } from './gates/monitor.js';
import { ScopeRegistry } from './gates/scope-guard.js';
import { SafeMerger } from './git/merger.js';
import { WorktreeManager } from './git/worktree.js';
import { FlashTeamOrchestrator } from './roles/orchestrator.js';
import { BoardEventBus } from './state/board.js';
import { StateStore } from './state/store.js';
import { PlanTaskInputSchema, VerifierVerdictSchema } from './types.js';
export const name = 'dsh-flashteam';
export const inject = [
    'sessions',
    'tools',
    'commands',
    'subagents',
    'sessionProjections',
];
export { Config };
const StatusProjectionStateSchema = z.object({ statusLine: z.string() });
function providerName(runtime, config = {}) {
    const rawConfig = config;
    const fromConfig = rawConfig.subagentProvider;
    if (typeof fromConfig === 'string' && fromConfig.trim().length > 0) {
        if (runtime.getProvider === undefined || runtime.getProvider(fromConfig) !== undefined)
            return fromConfig;
    }
    return undefined;
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function adapterCoordinatorSignal(agent) {
    return agent.signal;
}
function asRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value
        : undefined;
}
function asString(value, field) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`Missing or invalid ${field}`);
    }
    return value;
}
function asInteger(value, field) {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new Error(`Missing or invalid ${field}`);
    }
    return value;
}
function asObjectSchema(properties, required) {
    return {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
    };
}
function renderText(_args, value) {
    return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
}
function textResult(value) {
    return { value };
}
export function clampStatusLine(statusLine) {
    const normalized = statusLine.replace(/\s+/g, ' ').trim();
    return normalized.length <= 119 ? normalized : `${normalized.slice(0, 116)}...`;
}
export class DshSubagentAdapter {
    runtime;
    coordinator;
    provider;
    configuredProvider;
    parentSignal;
    activations = new Map();
    idsByRole = new Map();
    constructor(runtime, coordinator, parentSignal, provider, configuredProvider) {
        this.runtime = runtime;
        this.coordinator = coordinator;
        this.provider = provider;
        this.configuredProvider = configuredProvider;
        this.parentSignal = parentSignal;
    }
    get coordinatorAgent() {
        return this.coordinator;
    }
    async spawn(request) {
        const slug = request.taskId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const name = `${request.role}-${slug || 'task'}`.slice(0, 32).replace(/-+$/g, '');
        const provider = this.configuredProvider ?? this.provider ?? providerName(this.runtime);
        if (provider === undefined) {
            throw new Error('FlashTeam requires a registered DSH subagent provider (set config.subagentProvider).');
        }
        const agentOptions = request.model === undefined || request.model.trim().length === 0
            ? undefined
            : { model: request.model };
        const activation = await this.runtime.startActivation({
            provider,
            label: `flashteam-${request.role}-${request.taskId}`,
            name,
            cwd: request.cwd,
            prompt: [{ type: 'text', text: `${request.systemPrompt}\n\n${request.initialMessage}` }],
            parent: this.coordinator,
            signal: this.parentSignal,
            delivery: 'caller',
            ...(agentOptions === undefined ? {} : { agentOptions }),
        });
        this.activations.set(activation.childId, activation);
        this.idsByRole.set(`${request.role}:${request.taskId}:${request.round}`, activation.childId);
        return { sessionId: activation.childId };
    }
    async sendMessage(sessionId, message) {
        if (this.runtime.sendMessage === undefined) {
            throw new Error('The active subagent runtime cannot deliver messages');
        }
        await this.runtime.sendMessage(this.coordinator, sessionId, [{ type: 'text', text: message }], { signal: this.parentSignal });
    }
    async interrupt(sessionId) {
        const activation = this.activations.get(sessionId);
        if (activation !== undefined) {
            await activation.dispose();
            this.activations.delete(sessionId);
            return;
        }
        if (this.runtime.interrupt !== undefined) {
            this.runtime.interrupt(sessionId, { kind: 'user' });
        }
    }
    async disposeAll() {
        for (const sessionId of [...this.activations.keys()])
            await this.interrupt(sessionId);
        this.idsByRole.clear();
    }
}
export class FlashTeamRuntimeManager {
    ctx;
    pluginConfig;
    sessions = new Map();
    scopeRegistry;
    workerTaskIds = new Map();
    subagentAdapters = new Map();
    disposers = [];
    constructor(ctx, config, scopeRegistry) {
        this.ctx = ctx;
        this.pluginConfig = config;
        this.scopeRegistry = scopeRegistry ?? new ScopeRegistry();
    }
    get config() {
        return resolveConfig(this.pluginConfig);
    }
    get sessionProjections() {
        return this.ctx.sessionProjections;
    }
    get scopeGuard() {
        return this.scopeRegistry.createToolGuard();
    }
    getSession(agent) {
        const binding = this.scopeRegistry.get(agent.id);
        if (binding !== undefined) {
            const ownerId = this.resolveSessionOwnerId(agent);
            const ownerSession = this.sessions.get(ownerId);
            if (ownerSession !== undefined)
                return ownerSession;
            const repoSession = [...this.sessions.values()].find((session) => session.repoRoot === binding.repoRoot);
            if (repoSession !== undefined)
                return repoSession;
        }
        return this.sessions.get(this.resolveSessionOwnerId(agent));
    }
    resolveSessionOwnerId(agent) {
        const directOwner = this.scopeRegistry.getSessionOwner(agent.id);
        if (directOwner !== undefined)
            return directOwner;
        const binding = this.scopeRegistry.get(agent.id);
        if (binding !== undefined) {
            const ownerBinding = [...this.scopeRegistry.list()].find(([, candidate]) => candidate.role === 'coordinator' && candidate.repoRoot === binding.repoRoot);
            if (ownerBinding !== undefined)
                return ownerBinding[0];
            const repoSession = [...this.sessions.entries()].find(([, session]) => session.repoRoot === binding.repoRoot);
            if (repoSession !== undefined)
                return repoSession[0];
        }
        const runtimeOwners = this.ctx.subagents.childOwners;
        const runtimeOwner = runtimeOwners?.get(agent.id);
        if (runtimeOwner !== undefined)
            return runtimeOwner;
        const adapter = this.subagentAdapters.get(agent.id);
        if (adapter !== undefined)
            return adapter.coordinatorAgent.id;
        return agent.id;
    }
    async requireRole(exec, role) {
        const agent = exec.agent;
        if (agent === undefined)
            throw new Error('FlashTeam tools require an active agent');
        await this.bindRuntimeChild(agent.id);
        const binding = this.scopeRegistry.getAgentRole(agent.id);
        if (binding === undefined || binding.role !== role) {
            throw new Error(`FlashTeam tool requires the ${role} role`);
        }
        const session = this.getSession(agent);
        if (session === undefined)
            throw new Error('FlashTeam session is not initialized for this agent');
        return session;
    }
    async bindRuntimeChild(agentId) {
        const runtimeOwners = this.ctx.subagents.childOwners;
        const ownerId = runtimeOwners?.get(agentId);
        if (ownerId === undefined || this.scopeRegistry.get(agentId) !== undefined)
            return;
        const ownerSession = this.sessions.get(ownerId);
        if (ownerSession === undefined)
            return;
        const ledger = await ownerSession.store.readLedger();
        const task = Object.values(ledger.tasks).find((candidate) => candidate.workerSessionId === agentId);
        if (task === undefined)
            return;
        const binding = [...this.scopeRegistry.list()].find(([, candidate]) => candidate.role === 'worker' && candidate.taskId === task.id)?.[1];
        if (binding !== undefined) {
            this.scopeRegistry.bind(agentId, { ...binding, sessionOwnerId: ownerId });
            this.scopeRegistry.bindSessionOwner(agentId, ownerId);
            return;
        }
        this.scopeRegistry.bindSessionOwner(agentId, ownerId);
    }
    async ensureSession(agent) {
        const ownerId = this.resolveSessionOwnerId(agent);
        const existing = this.sessions.get(ownerId);
        if (existing !== undefined)
            return existing;
        const repoRoot = repoRootFor(agent);
        const store = new StateStore(repoRoot);
        const board = new BoardEventBus(store.boardPath);
        const worktrees = new WorktreeManager(repoRoot);
        const merger = new SafeMerger(repoRoot);
        const watchdog = new StallWatchdog({
            board,
            stallTimeoutMs: this.config.workerStallSec * 1000,
        });
        const getConfig = () => this.config;
        const subagents = this.subagentAdapterFor(agent, getConfig());
        const orchestrator = new FlashTeamOrchestrator({
            repoRoot,
            store,
            board,
            worktrees,
            merger,
            scopeRegistry: this.scopeRegistry,
            watchdog,
            subagents,
            getConfig,
        });
        const turnStoppingGate = orchestrator.createTurnStoppingGate();
        await store.init();
        await store.ensureGitIgnored();
        if (!(await store.ledgerExists())) {
            await worktrees.ensureIntegrationBranch();
            const ledger = await store.initLedger(new Date().toISOString(), worktrees.integrationBranch);
            await store.writeStateMarkdown(`# FlashTeam State\n\nRun: ${ledger.runId}\nIntegration branch: ${ledger.integrationBranch}\n`);
        }
        const session = {
            repoRoot,
            store,
            board,
            worktrees,
            merger,
            scopeRegistry: this.scopeRegistry,
            watchdog,
            orchestrator,
            turnStoppingGate,
            ownerAgentId: ownerId,
        };
        this.sessions.set(ownerId, session);
        return session;
    }
    async registerStatusProjection() {
        await this.ctx.sessionProjections.register({
            key: 'flashteam',
            stateSchema: StatusProjectionStateSchema,
            stateVersion: 1,
            init: (_header, _inheritedEventCount) => ({
                statusLine: 'FlashTeam · idle',
            }),
            apply: (state, event) => {
                const pluginRecord = event;
                if (pluginRecord.type !== 'plugin:dsh-flashteam/status')
                    return state;
                const statusLine = pluginRecord.data?.statusLine;
                return typeof statusLine === 'string'
                    ? { statusLine: clampStatusLine(statusLine) }
                    : state;
            },
            wire: {
                viewSchema: StatusProjectionStateSchema,
                view: (state) => state,
            },
        });
        await this.publishAllAgentStatuses();
    }
    async publishAllAgentStatuses() {
        const agents = this.ctx.agents;
        if (agents?.list === undefined)
            return;
        for (const agent of agents.list()) {
            const session = await this.ensureSession(agent);
            await this.publishStatus(agent, session);
        }
    }
    async publishStatus(agent, session) {
        try {
            const statusLine = clampStatusLine(await session.orchestrator.getStatusSummary());
            const typedAgent = agent;
            if (typedAgent.session !== undefined) {
                appendPluginRecord(typedAgent.session, 'plugin:dsh-flashteam/status', { statusLine });
            }
        }
        catch {
            return;
        }
    }
    registerTools() {
        const definitions = this.createToolDefinitions();
        const disposers = definitions.map((definition) => this.ctx.tools.register(definition));
        return () => {
            for (const dispose of disposers.reverse())
                dispose();
        };
    }
    registerGuard() {
        return this.ctx.tools.guard(this.scopeRegistry.createToolGuard());
    }
    registerHooks() {
        const stop = this.ctx.on('agent/turn-stopping', async (payload) => {
            const session = this.getSession(payload.agent);
            if (session === undefined)
                return;
            await session.turnStoppingGate.handleTurnStopping({
                agent: payload.agent,
                turn: payload.turn,
                signal: payload.signal,
            });
            await this.publishStatus(payload.agent, session);
        });
        return () => stop();
    }
    addDisposer(disposer) {
        this.disposers.push(disposer);
    }
    async dispose() {
        for (const adapter of this.subagentAdapters.values())
            await adapter.disposeAll();
        for (const session of this.sessions.values())
            session.watchdog.stopAll();
        for (const dispose of [...this.disposers].reverse())
            await dispose();
        this.sessions.clear();
        this.subagentAdapters.clear();
    }
    subagentAdapterFor(agent, config) {
        const runtime = this.ctx.subagents;
        const ownerId = this.resolveSessionOwnerId(agent);
        let adapter = this.subagentAdapters.get(ownerId);
        if (adapter === undefined) {
            const runtimeRecord = asRecord(runtime);
            const parentSignal = runtimeRecord?.parentSignal;
            const signal = parentSignal instanceof AbortSignal
                ? parentSignal
                : agent.signal
                    ?? (adapterCoordinatorSignal(agent) ?? new AbortController().signal);
            const configuredProvider = config?.subagentProvider?.trim();
            adapter = new DshSubagentAdapter(runtime, agent, signal, providerName(runtime, config), configuredProvider === undefined || configuredProvider.length === 0 ? undefined : configuredProvider);
            this.subagentAdapters.set(ownerId, adapter);
        }
        return adapter;
    }
    createToolDefinitions() {
        const stringSchema = { type: 'string' };
        const integerSchema = { type: 'integer' };
        const booleanSchema = { type: 'boolean' };
        const stringArraySchema = { type: 'array', items: stringSchema };
        const planTaskSchema = asObjectSchema({
            id: stringSchema,
            title: stringSchema,
            briefPath: stringSchema,
            dependsOn: stringArraySchema,
            writeScopes: stringArraySchema,
            acceptanceCriteria: stringArraySchema,
        }, ['id', 'title', 'briefPath', 'dependsOn', 'writeScopes', 'acceptanceCriteria']);
        const verdictSchema = asObjectSchema({
            taskId: stringSchema,
            round: integerSchema,
            wtreeHash: stringSchema,
            decision: { type: 'string', enum: ['PASS', 'REVISE'] },
            findings: {
                type: 'array',
                items: asObjectSchema({
                    axis: { type: 'string', enum: ['spec', 'standards', 'tests'] },
                    severity: { type: 'string', enum: ['blocker', 'minor'] },
                    file: stringSchema,
                    line: integerSchema,
                    message: stringSchema,
                    requiredFix: stringSchema,
                }, ['axis', 'severity', 'file', 'message', 'requiredFix']),
            },
        }, ['taskId', 'round', 'wtreeHash', 'decision', 'findings']);
        const define = (name, description, parameters, required, execute) => ({
            name,
            description,
            parameters: asObjectSchema(parameters, required),
            output: {
                schema: asObjectSchema({ value: { type: 'string' } }, ['value']),
                render: (args, value) => {
                    const record = asRecord(value);
                    return renderText(args, typeof record?.value === 'string' ? record.value : value);
                },
            },
            execute: async (args, exec) => {
                const result = await execute(args, exec);
                return { value: typeof result === 'string' ? result : JSON.stringify(result) };
            },
        });
        return [
            define('ft_plan_submit', 'Submit the validated FlashTeam task DAG and task briefs.', {
                tasks: { type: 'array', items: planTaskSchema },
                briefs: { type: 'object', additionalProperties: true },
            }, ['tasks'], async (args, exec) => {
                const session = await this.requireRole(exec, 'coordinator');
                const record = asRecord(args) ?? {};
                const tasks = PlanTaskInputSchema.array().parse(record.tasks);
                const briefs = {};
                const rawBriefs = asRecord(record.briefs) ?? {};
                for (const [key, value] of Object.entries(rawBriefs)) {
                    if (typeof value === 'string')
                        briefs[key] = value;
                }
                const result = await session.orchestrator.submitPlan(tasks, briefs);
                return `Plan accepted: ${result.topologicalOrder.length} tasks.`;
            }),
            define('ft_wait_events', 'Sleep zero-token until new FlashTeam board events arrive.', {
                cursor: integerSchema,
                timeoutMs: integerSchema,
            }, ['cursor'], async (args, exec) => {
                const session = await this.requireRole(exec, 'coordinator');
                const record = asRecord(args) ?? {};
                const events = await session.board.waitForEvent(asInteger(record.cursor, 'cursor'), {
                    timeoutMs: typeof record.timeoutMs === 'number' ? record.timeoutMs : undefined,
                    signal: exec.signal,
                });
                return `Received ${events.length} FlashTeam board event(s).`;
            }),
            define('ft_escalate_resolve', 'Resolve a FlashTeam task that needs human attention.', {
                taskId: stringSchema,
                action: { type: 'string', enum: ['retry_fresh', 'abort', 'mark_done'] },
                guidance: stringSchema,
            }, ['taskId', 'action'], async (args, exec) => {
                const session = await this.requireRole(exec, 'coordinator');
                const record = asRecord(args) ?? {};
                const task = await session.orchestrator.resolveEscalation(asString(record.taskId, 'taskId'), asString(record.action, 'action'), typeof record.guidance === 'string' ? record.guidance : undefined);
                await this.publishStatus(exec.agent, session);
                return `Task ${task.id} resolved as ${task.status}.`;
            }),
            define('ft_task_complete', 'Run the deterministic evidence gate for the calling worker task.', { taskId: stringSchema }, ['taskId'], async (args, exec) => {
                const session = await this.requireRole(exec, 'worker');
                const record = asRecord(args) ?? {};
                const taskId = asString(record.taskId, 'taskId');
                this.workerTaskIds.set(exec.agent.id, taskId);
                const result = await session.orchestrator.handleWorkerComplete(taskId, exec.agent?.id);
                if (!result.passed) {
                    throw new Error(`FlashTeam evidence gate failed: ${result.feedback}`);
                }
                await this.publishStatus(exec.agent, session);
                return `Task ${taskId} passed the evidence gate and moved to verification.`;
            }),
            define('ft_verdict_submit', 'Submit the schema-validated adversarial verifier verdict.', verdictSchema, ['taskId', 'round', 'wtreeHash', 'decision', 'findings'], async (args, exec) => {
                const session = await this.requireRole(exec, 'verifier');
                const verdict = VerifierVerdictSchema.parse(args);
                const binding = this.scopeRegistry.getAgentRole(exec.agent.id);
                if (binding?.role !== 'verifier' || binding.taskId !== verdict.taskId) {
                    throw new Error('Verifier session is not assigned to the submitted task');
                }
                const task = await session.orchestrator.handleVerdict(verdict, exec.agent?.id);
                await this.publishStatus(exec.agent, session);
                return `Verdict ${verdict.decision} recorded for ${task.id} (${task.status}).`;
            }),
            define('ft_read_board', 'Read a bounded tail of the FlashTeam board.', { cursor: integerSchema, limit: integerSchema }, [], async (args, exec) => {
                const agent = exec.agent;
                if (agent === undefined)
                    throw new Error('FlashTeam tools require an active agent');
                const binding = this.scopeRegistry.get(agent.id);
                if (binding === undefined)
                    throw new Error('FlashTeam tool requires an initialized FlashTeam role');
                const session = await this.requireRole(exec, binding.role);
                const record = asRecord(args) ?? {};
                const events = await session.board.readSince(typeof record.cursor === 'number' ? record.cursor : 0, typeof record.limit === 'number' ? Math.min(record.limit, 200) : 20);
                return events.map((event) => `#${event.seq} [${event.kind}] ${event.from} -> ${event.to}: ${event.summary}`).join('\n') || 'Board is empty.';
            }),
        ];
    }
    async requireSession(exec) {
        const agent = exec.agent;
        if (agent === undefined)
            throw new Error('FlashTeam tools require an active agent');
        const session = this.getSession(agent);
        if (session === undefined)
            throw new Error('FlashTeam session is not initialized for this agent');
        return session;
    }
}
function repoRootFor(agent) {
    const cwd = agent.session?.header?.cwd;
    return cwd === undefined || cwd.trim().length === 0 ? process.cwd() : cwd;
}
export function apply(ctx, pluginConfig, scopeRegistry) {
    const config = resolveConfig(pluginConfig);
    const manager = new FlashTeamRuntimeManager(ctx, config, scopeRegistry);
    const disposeGuard = manager.registerGuard();
    const disposeTools = manager.registerTools();
    const disposeCommands = registerSlashCommands(ctx, manager);
    const disposeHooks = manager.registerHooks();
    let disposed = false;
    let statusProjectionReady;
    const statusHooks = [];
    const disposeStatus = ctx.on('agent/created', (payload) => {
        const publish = async () => {
            await statusProjectionReady;
            if (disposed)
                return;
            const session = await manager.ensureSession(payload.agent);
            await manager.publishStatus(payload.agent, session);
        };
        const pending = publish().catch(() => undefined);
        statusHooks.push(() => pending);
        void pending;
    });
    const dispose = () => {
        if (disposed)
            return;
        disposed = true;
        void statusProjectionReady;
        disposeStatus();
        for (const hook of statusHooks)
            void hook();
        disposeHooks();
        disposeCommands();
        disposeTools();
        disposeGuard();
        void manager.dispose();
    };
    ctx.on('dispose', dispose);
    statusProjectionReady = manager.registerStatusProjection().then(() => manager.publishAllAgentStatuses()).catch(() => undefined);
    return dispose;
}
export { BoardEventBus } from './state/board.js';
export { DEFAULT_CONFIG, resolveConfig } from './config.js';
export { FlashTeamOrchestrator } from './roles/orchestrator.js';
export { SafeMerger } from './git/merger.js';
export { ScopeRegistry } from './gates/scope-guard.js';
export { StallWatchdog } from './gates/monitor.js';
export { StateStore } from './state/store.js';
export { WorktreeManager } from './git/worktree.js';
//# sourceMappingURL=index.js.map