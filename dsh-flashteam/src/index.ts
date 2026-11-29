import * as path from 'node:path';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session';
import { appendPluginRecord } from '@deepseek-ai/dsh-session';
import type { SessionLogOffset } from '@deepseek-ai/dsh-session';
import type { ToolDefinition, ToolGuard, ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools/src/json-schema.ts';
import { z } from 'zod';
import { registerSlashCommands } from './commands/slash.js';
import type { FlashTeamRepoSession, SlashCommandRuntime } from './commands/slash.js';
import { Config, resolveConfig } from './config.js';
import type { FlashTeamVolatileConfig } from './config.js';
import { StallWatchdog } from './gates/monitor.js';
import { ScopeRegistry } from './gates/scope-guard.js';
import type { AgentRoleBinding } from './gates/scope-guard.js';
import type { SteerableAgent } from './gates/evidence-runner.js';
import { SafeMerger } from './git/merger.js';
import { WorktreeManager } from './git/worktree.js';
import { FlashTeamOrchestrator } from './roles/orchestrator.js';
import type { SubagentAdapter, SubagentSpawnRequest } from './roles/orchestrator.js';
import { BoardEventBus } from './state/board.js';
import { StateStore } from './state/store.js';
import type { EscalationAction } from './roles/orchestrator.js';
import type {
  FlashTeamConfig,
  PlanTaskInput,
  TaskLedger,
  TaskRecord,
  VerifierVerdict,
} from './types.js';
import { PlanTaskInputSchema, VerifierVerdictSchema } from './types.js';

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:dsh-flashteam/status': { statusLine: string };
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    flashteam: { statusLine: string };
  }
}

export const name = 'dsh-flashteam';
export const inject = [
  'sessions',
  'tools',
  'commands',
  'subagents',
  'sessionProjections',
] as const;

export { Config };

export interface FlashTeamPluginServices {
  sessions: unknown;
  tools: {
    guard(guard: ToolGuard): () => void;
    register(definition: ToolDefinition): () => void;
  };
  commands: Parameters<typeof registerSlashCommands>[0]['commands'];
  subagents: unknown;
  sessionProjections: {
    register(definition: unknown): Promise<unknown>;
  };
}

export interface FlashTeamPluginContext extends FlashTeamPluginServices {
  on<K extends 'dispose' | 'agent/turn-stopping' | 'agent/created'>(
    event: K,
    listener: K extends 'dispose' ? () => void
      : K extends 'agent/turn-stopping' ? (payload: {
        agent: Agent;
        turn: number;
        signal?: AbortSignal;
      }) => Promise<void> | void
      : (payload: { agent: Agent }) => void,
  ): () => boolean;
}

const StatusProjectionStateSchema = z.object({ statusLine: z.string() });

type StatusProjectionState = z.infer<typeof StatusProjectionStateSchema>;
type ContentBlock = { type: 'text'; text: string };
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

interface SubagentRuntimeLike {
  parent?: Agent;
  getProvider?(name: string): unknown;
  startActivation(spec: {
    provider?: string;
    label: string;
    name?: string;
    cwd: string;
    prompt: ContentBlock[];
    parent: Agent;
    signal?: AbortSignal;
    delivery: 'parent' | 'caller';
    agentOptions?: { model?: string };
  }): Promise<{ childId: string; dispose(): Promise<void> }>;
  sendMessage?(sender: Agent, targetId: string, content: ContentBlock[], options: { signal: AbortSignal }): Promise<unknown>;
  interrupt?(targetId: string, authority: { kind: 'user' }): void;
}

function providerName(
  runtime: SubagentRuntimeLike,
  config: FlashTeamConfig | Record<string, unknown> = {},
): string | undefined {
  const rawConfig = config as Record<string, unknown>;
  const fromConfig = rawConfig.subagentProvider;
  if (typeof fromConfig === 'string' && fromConfig.trim().length > 0) {
    if (runtime.getProvider === undefined || runtime.getProvider(fromConfig) !== undefined) return fromConfig;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function adapterCoordinatorSignal(agent: Agent): AbortSignal | undefined {
  return (agent as Agent & { signal?: AbortSignal }).signal;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Missing or invalid ${field}`);
  }
  return value;
}

function asInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`Missing or invalid ${field}`);
  }
  return value;
}

function asObjectSchema(properties: Record<string, unknown>, required: string[]) {
  return {
    type: 'object' as const,
    properties,
    required,
    additionalProperties: false,
  } as ObjectJsonSchema & Record<string, unknown>;
}

function renderText(_args: unknown, value: unknown): ContentBlock[] {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
}

function textResult(value: string): { value: string } {
  return { value };
}

export function clampStatusLine(statusLine: string): string {
  const normalized = statusLine.replace(/\s+/g, ' ').trim();
  return normalized.length <= 119 ? normalized : `${normalized.slice(0, 116)}...`;
}

export class DshSubagentAdapter implements SubagentAdapter {
  private readonly runtime: SubagentRuntimeLike;
  private readonly coordinator: Agent;
  private readonly provider?: string;
  private readonly configuredProvider?: string;
  private readonly parentSignal: AbortSignal;
  private readonly activations = new Map<string, { dispose(): Promise<void> }>();
  private readonly idsByRole = new Map<string, string>();

  constructor(runtime: SubagentRuntimeLike, coordinator: Agent, parentSignal: AbortSignal, provider?: string, configuredProvider?: string) {
    this.runtime = runtime;
    this.coordinator = coordinator;
    this.provider = provider;
    this.configuredProvider = configuredProvider;
    this.parentSignal = parentSignal;
  }

  get coordinatorAgent(): Agent {
    return this.coordinator;
  }

  async spawn(request: SubagentSpawnRequest): Promise<{ sessionId: string }> {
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

  async sendMessage(sessionId: string, message: string): Promise<void> {
    if (this.runtime.sendMessage === undefined) {
      throw new Error('The active subagent runtime cannot deliver messages');
    }
    await this.runtime.sendMessage(
      this.coordinator,
      sessionId,
      [{ type: 'text', text: message }],
      { signal: this.parentSignal },
    );
  }

  async interrupt(sessionId: string): Promise<void> {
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

  async disposeAll(): Promise<void> {
    for (const sessionId of [...this.activations.keys()]) await this.interrupt(sessionId);
    this.idsByRole.clear();
  }
}

export class FlashTeamRuntimeManager implements SlashCommandRuntime {
  private readonly ctx: FlashTeamPluginContext;
  private readonly pluginConfig?: Partial<FlashTeamConfig> | Partial<FlashTeamVolatileConfig>;
  private readonly sessions = new Map<string, FlashTeamRepoSession>();
  private readonly scopeRegistry: ScopeRegistry;
  private readonly workerTaskIds = new Map<string, string>();
  private readonly subagentAdapters = new Map<string, DshSubagentAdapter>();
  private readonly disposers: Array<() => void | Promise<void>> = [];

  constructor(
    ctx: FlashTeamPluginContext,
    config: FlashTeamConfig | Partial<FlashTeamConfig> | Partial<FlashTeamVolatileConfig>,
    scopeRegistry?: ScopeRegistry,
  ) {
    this.ctx = ctx;
    this.pluginConfig = config;
    this.scopeRegistry = scopeRegistry ?? new ScopeRegistry();
  }

  private get config(): FlashTeamConfig {
    return resolveConfig(this.pluginConfig);
  }

  get sessionProjections(): FlashTeamPluginContext['sessionProjections'] {
    return this.ctx.sessionProjections;
  }

  get scopeGuard(): ToolGuard {
    return this.scopeRegistry.createToolGuard();
  }

  getSession(agent: Agent): FlashTeamRepoSession | undefined {
    const binding = this.scopeRegistry.get(agent.id);
    if (binding !== undefined) {
      const ownerId = this.resolveSessionOwnerId(agent);
      const ownerSession = this.sessions.get(ownerId);
      if (ownerSession !== undefined) return ownerSession;
      const repoSession = [...this.sessions.values()].find(
        (session) => session.repoRoot === binding.repoRoot);
      if (repoSession !== undefined) return repoSession;
    }
    return this.sessions.get(this.resolveSessionOwnerId(agent));
  }

  resolveSessionOwnerId(agent: Agent): string {
    const directOwner = this.scopeRegistry.getSessionOwner(agent.id);
    if (directOwner !== undefined) return directOwner;
    const binding = this.scopeRegistry.get(agent.id);
    if (binding !== undefined) {
      const ownerBinding = [...this.scopeRegistry.list()].find(
        ([, candidate]) => candidate.role === 'coordinator' && candidate.repoRoot === binding.repoRoot);
      if (ownerBinding !== undefined) return ownerBinding[0];
      const repoSession = [...this.sessions.entries()].find(
        ([, session]) => session.repoRoot === binding.repoRoot);
      if (repoSession !== undefined) return repoSession[0];
    }
    const runtimeOwners = (this.ctx.subagents as unknown as { childOwners?: ReadonlyMap<string, string> }).childOwners;
    const runtimeOwner = runtimeOwners?.get(agent.id);
    if (runtimeOwner !== undefined) return runtimeOwner;
    const adapter = this.subagentAdapters.get(agent.id);
    if (adapter !== undefined) return adapter.coordinatorAgent.id;
    return agent.id;
  }

  private async requireRole(exec: ToolRunContext, role: 'coordinator' | 'worker' | 'verifier'): Promise<FlashTeamRepoSession> {
    const agent = exec.agent as Agent | undefined;
    if (agent === undefined) throw new Error('FlashTeam tools require an active agent');
    await this.bindRuntimeChild(agent.id);
    const binding = this.scopeRegistry.getAgentRole(agent.id);
    if (binding === undefined || binding.role !== role) {
      throw new Error(`FlashTeam tool requires the ${role} role`);
    }
    const session = this.getSession(agent);
    if (session === undefined) throw new Error('FlashTeam session is not initialized for this agent');
    return session;
  }

  private async bindRuntimeChild(agentId: string): Promise<void> {
    const runtimeOwners = (this.ctx.subagents as unknown as { childOwners?: ReadonlyMap<string, string> }).childOwners;
    const ownerId = runtimeOwners?.get(agentId);
    if (ownerId === undefined || this.scopeRegistry.get(agentId) !== undefined) return;
    const ownerSession = this.sessions.get(ownerId);
    if (ownerSession === undefined) return;
    const ledger = await ownerSession.store.readLedger();
    const task = Object.values(ledger.tasks).find((candidate) => candidate.workerSessionId === agentId);
    if (task === undefined) return;
    const binding = [...this.scopeRegistry.list()].find(([, candidate]) =>
      candidate.role === 'worker' && candidate.taskId === task.id)?.[1];
    if (binding !== undefined) {
      this.scopeRegistry.bind(agentId, { ...binding, sessionOwnerId: ownerId });
      this.scopeRegistry.bindSessionOwner(agentId, ownerId);
      return;
    }
    this.scopeRegistry.bindSessionOwner(agentId, ownerId);
  }

  async ensureSession(agent: Agent): Promise<FlashTeamRepoSession> {
    const ownerId = this.resolveSessionOwnerId(agent);
    const existing = this.sessions.get(ownerId);
    if (existing !== undefined) return existing;

    const repoRoot = repoRootFor(agent);
    const store = new StateStore(repoRoot);
    const board = new BoardEventBus(store.boardPath);
    const worktrees = new WorktreeManager(repoRoot);
    const merger = new SafeMerger(repoRoot);
    const watchdog = new StallWatchdog({
      board,
      stallTimeoutMs: this.config.workerStallSec * 1000,
    });
    const getConfig = (): FlashTeamConfig => this.config;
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

    const session: FlashTeamRepoSession = {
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

  async registerStatusProjection(): Promise<void> {
    await this.ctx.sessionProjections.register({
      key: 'flashteam',
      stateSchema: StatusProjectionStateSchema,
      stateVersion: 1,
      init: (_header: SessionHeader, _inheritedEventCount: SessionLogOffset): StatusProjectionState => ({
        statusLine: 'FlashTeam · idle',
      }),
      apply: (state: StatusProjectionState, event: SessionEvent): StatusProjectionState => {
        const pluginRecord = event as unknown as {
          type?: string;
          data?: { statusLine?: unknown };
        };
        if (pluginRecord.type !== 'plugin:dsh-flashteam/status') return state;
        const statusLine = pluginRecord.data?.statusLine;
        return typeof statusLine === 'string'
          ? { statusLine: clampStatusLine(statusLine) }
          : state;
      },
      wire: {
        viewSchema: StatusProjectionStateSchema,
        view: (state: StatusProjectionState): StatusProjectionState => state,
      },
    });
    await this.publishAllAgentStatuses();
  }

  async publishAllAgentStatuses(): Promise<void> {
    const agents = (this.ctx as unknown as { agents?: { list?(): Agent[] } }).agents;
    if (agents?.list === undefined) return;
    for (const agent of agents.list()) {
      const session = await this.ensureSession(agent);
      await this.publishStatus(agent, session);
    }
  }

  async publishStatus(agent: Agent, session: FlashTeamRepoSession): Promise<void> {
    try {
      const statusLine = clampStatusLine(await session.orchestrator.getStatusSummary());
      const typedAgent = agent as Agent & { session?: Session };
      if (typedAgent.session !== undefined) {
        appendPluginRecord(typedAgent.session, 'plugin:dsh-flashteam/status', { statusLine });
      }
    } catch {
      return;
    }
  }

  registerTools(): () => void {
    const definitions = this.createToolDefinitions();
    const disposers = definitions.map((definition) => this.ctx.tools.register(definition));
    return () => {
      for (const dispose of disposers.reverse()) dispose();
    };
  }

  registerGuard(): () => void {
    return this.ctx.tools.guard(this.scopeRegistry.createToolGuard());
  }

  registerHooks(): () => void {
    const stop = this.ctx.on('agent/turn-stopping', async (payload) => {
      const session = this.getSession(payload.agent);
      if (session === undefined) return;
      await session.turnStoppingGate.handleTurnStopping({
        agent: payload.agent as Agent & SteerableAgent,
        turn: payload.turn,
        signal: payload.signal,
      });
      await this.publishStatus(payload.agent, session);
    });
    return () => stop();
  }

  addDisposer(disposer: () => void | Promise<void>): void {
    this.disposers.push(disposer);
  }

  async dispose(): Promise<void> {
    for (const adapter of this.subagentAdapters.values()) await adapter.disposeAll();
    for (const session of this.sessions.values()) session.watchdog.stopAll();
    for (const dispose of [...this.disposers].reverse()) await dispose();
    this.sessions.clear();
    this.subagentAdapters.clear();
  }

  private subagentAdapterFor(agent: Agent, config?: FlashTeamConfig): SubagentAdapter {
    const runtime = this.ctx.subagents as unknown as SubagentRuntimeLike;
    const ownerId = this.resolveSessionOwnerId(agent);
    let adapter = this.subagentAdapters.get(ownerId);
    if (adapter === undefined) {
      const runtimeRecord = asRecord(runtime);
      const parentSignal = runtimeRecord?.parentSignal;
      const signal = parentSignal instanceof AbortSignal
        ? parentSignal
        : (agent as Agent & { signal?: AbortSignal }).signal
          ?? (adapterCoordinatorSignal(agent) ?? new AbortController().signal);
      const configuredProvider = config?.subagentProvider?.trim();
      adapter = new DshSubagentAdapter(
        runtime,
        agent,
        signal,
        providerName(runtime, config),
        configuredProvider === undefined || configuredProvider.length === 0 ? undefined : configuredProvider,
      );
      this.subagentAdapters.set(ownerId, adapter);
    }
    return adapter;
  }

  private createToolDefinitions(): ToolDefinition[] {
    const stringSchema = { type: 'string' as const };
    const integerSchema = { type: 'integer' as const };
    const booleanSchema = { type: 'boolean' as const };
    const stringArraySchema = { type: 'array' as const, items: stringSchema };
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
      decision: { type: 'string' as const, enum: ['PASS', 'REVISE'] },
      findings: {
        type: 'array' as const,
        items: asObjectSchema({
          axis: { type: 'string' as const, enum: ['spec', 'standards', 'tests'] },
          severity: { type: 'string' as const, enum: ['blocker', 'minor'] },
          file: stringSchema,
          line: integerSchema,
          message: stringSchema,
          requiredFix: stringSchema,
        }, ['axis', 'severity', 'file', 'message', 'requiredFix']),
      },
    }, ['taskId', 'round', 'wtreeHash', 'decision', 'findings']);

    const define = (
      name: string,
      description: string,
      parameters: Record<string, unknown>,
      required: string[],
      execute: (args: unknown, exec: ToolRunContext) => Promise<JsonValue>,
    ): ToolDefinition => ({
      name,
      description,
      parameters: asObjectSchema(parameters, required),
      output: {
        schema: asObjectSchema({ value: { type: 'string' } }, ['value']),
        render: (args: unknown, value: JsonValue) => {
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
      define(
        'ft_plan_submit',
        'Submit the validated FlashTeam task DAG and task briefs.',
        {
          tasks: { type: 'array', items: planTaskSchema },
          briefs: { type: 'object', additionalProperties: true },
        },
        ['tasks'],
        async (args, exec) => {
          const session = await this.requireRole(exec, 'coordinator');
          const record = asRecord(args) ?? {};
          const tasks = PlanTaskInputSchema.array().parse(record.tasks) as PlanTaskInput[];
          const briefs: Record<string, string> = {};
          const rawBriefs = asRecord(record.briefs) ?? {};
          for (const [key, value] of Object.entries(rawBriefs)) {
            if (typeof value === 'string') briefs[key] = value;
          }
          const result = await session.orchestrator.submitPlan(tasks, briefs);
          return `Plan accepted: ${result.topologicalOrder.length} tasks.`;
        },
      ),
      define(
        'ft_wait_events',
        'Sleep zero-token until new FlashTeam board events arrive.',
        {
          cursor: integerSchema,
          timeoutMs: integerSchema,
        },
        ['cursor'],
        async (args, exec) => {
          const session = await this.requireRole(exec, 'coordinator');
          const record = asRecord(args) ?? {};
          const events = await session.board.waitForEvent(asInteger(record.cursor, 'cursor'), {
            timeoutMs: typeof record.timeoutMs === 'number' ? record.timeoutMs : undefined,
            signal: exec.signal,
          });
          return `Received ${events.length} FlashTeam board event(s).`;
        },
      ),
      define(
        'ft_escalate_resolve',
        'Resolve a FlashTeam task that needs human attention.',
        {
          taskId: stringSchema,
          action: { type: 'string', enum: ['retry_fresh', 'abort', 'mark_done'] },
          guidance: stringSchema,
        },
        ['taskId', 'action'],
        async (args, exec) => {
          const session = await this.requireRole(exec, 'coordinator');
          const record = asRecord(args) ?? {};
          const task = await session.orchestrator.resolveEscalation(
            asString(record.taskId, 'taskId'),
            asString(record.action, 'action') as EscalationAction,
            typeof record.guidance === 'string' ? record.guidance : undefined,
          );
          await this.publishStatus(exec.agent as Agent, session);
          return `Task ${task.id} resolved as ${task.status}.`;
        },
      ),
      define(
        'ft_task_complete',
        'Run the deterministic evidence gate for the calling worker task.',
        { taskId: stringSchema },
        ['taskId'],
        async (args, exec) => {
          const session = await this.requireRole(exec, 'worker');
          const record = asRecord(args) ?? {};
          const taskId = asString(record.taskId, 'taskId');
          this.workerTaskIds.set((exec.agent as Agent).id, taskId);
          const result = await session.orchestrator.handleWorkerComplete(taskId, exec.agent?.id);
          if (!result.passed) {
            throw new Error(`FlashTeam evidence gate failed: ${result.feedback}`);
          }
          await this.publishStatus(exec.agent as Agent, session);
          return `Task ${taskId} passed the evidence gate and moved to verification.`;
        },
      ),
      define(
        'ft_verdict_submit',
        'Submit the schema-validated adversarial verifier verdict.',
        verdictSchema,
        ['taskId', 'round', 'wtreeHash', 'decision', 'findings'],
        async (args, exec) => {
          const session = await this.requireRole(exec, 'verifier');
          const verdict: VerifierVerdict = VerifierVerdictSchema.parse(args);
          const binding = this.scopeRegistry.getAgentRole((exec.agent as Agent).id);
          if (binding?.role !== 'verifier' || binding.taskId !== verdict.taskId) {
            throw new Error('Verifier session is not assigned to the submitted task');
          }
          const task = await session.orchestrator.handleVerdict(verdict, exec.agent?.id);
          await this.publishStatus(exec.agent as Agent, session);
          return `Verdict ${verdict.decision} recorded for ${task.id} (${task.status}).`;
        },
      ),
      define(
        'ft_read_board',
        'Read a bounded tail of the FlashTeam board.',
        { cursor: integerSchema, limit: integerSchema },
        [],
        async (args, exec) => {
          const agent = exec.agent as Agent | undefined;
          if (agent === undefined) throw new Error('FlashTeam tools require an active agent');
          const binding = this.scopeRegistry.get(agent.id);
          if (binding === undefined) throw new Error('FlashTeam tool requires an initialized FlashTeam role');
          const session = await this.requireRole(exec, binding.role);
          const record = asRecord(args) ?? {};
          const events = await session.board.readSince(
            typeof record.cursor === 'number' ? record.cursor : 0,
            typeof record.limit === 'number' ? Math.min(record.limit, 200) : 20,
          );
          return events.map((event) =>
            `#${event.seq} [${event.kind}] ${event.from} -> ${event.to}: ${event.summary}`).join('\n') || 'Board is empty.';
        },
      ),
    ];
  }

  private async requireSession(exec: ToolRunContext): Promise<FlashTeamRepoSession> {
    const agent = exec.agent as Agent | undefined;
    if (agent === undefined) throw new Error('FlashTeam tools require an active agent');
    const session = this.getSession(agent);
    if (session === undefined) throw new Error('FlashTeam session is not initialized for this agent');
    return session;
  }
}

function repoRootFor(agent: Agent): string {
  const cwd = (agent as Agent & { session?: Session }).session?.header?.cwd;
  return cwd === undefined || cwd.trim().length === 0 ? process.cwd() : cwd;
}

export function apply(
  ctx: FlashTeamPluginContext,
  pluginConfig?: Partial<FlashTeamConfig> | Partial<FlashTeamVolatileConfig>,
  scopeRegistry?: ScopeRegistry,
): () => void {
  const config = resolveConfig(pluginConfig);
  const manager = new FlashTeamRuntimeManager(ctx, config, scopeRegistry);

  const disposeGuard = manager.registerGuard();
  const disposeTools = manager.registerTools();
  const disposeCommands = registerSlashCommands(ctx, manager);
  const disposeHooks = manager.registerHooks();
  let disposed = false;
  let statusProjectionReady: Promise<void> | undefined;
  const statusHooks: Array<() => Promise<void>> = [];
  const disposeStatus = ctx.on('agent/created', (payload) => {
    const publish = async (): Promise<void> => {
      await statusProjectionReady;
      if (disposed) return;
      const session = await manager.ensureSession(payload.agent);
      await manager.publishStatus(payload.agent, session);
    };
    const pending = publish().catch(() => undefined);
    statusHooks.push(() => pending);
    void pending;
  });
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    void statusProjectionReady;
    disposeStatus();
    for (const hook of statusHooks) void hook();
    disposeHooks();
    disposeCommands();
    disposeTools();
    disposeGuard();
    void manager.dispose();
  };
  ctx.on('dispose', dispose);

  statusProjectionReady = manager.registerStatusProjection().then(
    () => manager.publishAllAgentStatuses(),
  ).catch(() => undefined);

  return dispose;
}

export type {
  FlashTeamConfig,
  FlashTeamRepoSession,
  PlanTaskInput,
  SlashCommandRuntime,
  SubagentAdapter,
  TaskLedger,
  TaskRecord,
  VerifierVerdict,
};
export { BoardEventBus } from './state/board.js';
export { DEFAULT_CONFIG, resolveConfig } from './config.js';
export { FlashTeamOrchestrator } from './roles/orchestrator.js';
export { SafeMerger } from './git/merger.js';
export { ScopeRegistry } from './gates/scope-guard.js';
export { StallWatchdog } from './gates/monitor.js';
export { StateStore } from './state/store.js';
export { WorktreeManager } from './git/worktree.js';
