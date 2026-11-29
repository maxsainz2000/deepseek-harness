import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolDefinition, ToolGuard } from '@deepseek-ai/dsh-tools';
import { registerSlashCommands } from './commands/slash.js';
import type { FlashTeamRepoSession, SlashCommandRuntime } from './commands/slash.js';
import { Config } from './config.js';
import type { FlashTeamVolatileConfig } from './config.js';
import { ScopeRegistry } from './gates/scope-guard.js';
import type { SubagentAdapter, SubagentSpawnRequest } from './roles/orchestrator.js';
import type { FlashTeamConfig, PlanTaskInput, TaskLedger, TaskRecord, VerifierVerdict } from './types.js';
declare module '@deepseek-ai/dsh-session/types' {
    interface PluginRecordMap {
        'plugin:dsh-flashteam/status': {
            statusLine: string;
        };
    }
}
declare module '@deepseek-ai/dsh-session-projection/types' {
    interface SessionProjectionMap {
        flashteam: {
            statusLine: string;
        };
    }
}
export declare const name = "dsh-flashteam";
export declare const inject: readonly ["sessions", "tools", "commands", "subagents", "sessionProjections"];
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
    on<K extends 'dispose' | 'agent/turn-stopping' | 'agent/created'>(event: K, listener: K extends 'dispose' ? () => void : K extends 'agent/turn-stopping' ? (payload: {
        agent: Agent;
        turn: number;
        signal?: AbortSignal;
    }) => Promise<void> | void : (payload: {
        agent: Agent;
    }) => void): () => boolean;
}
type ContentBlock = {
    type: 'text';
    text: string;
};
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
        agentOptions?: {
            model?: string;
        };
    }): Promise<{
        childId: string;
        dispose(): Promise<void>;
    }>;
    sendMessage?(sender: Agent, targetId: string, content: ContentBlock[], options: {
        signal: AbortSignal;
    }): Promise<unknown>;
    interrupt?(targetId: string, authority: {
        kind: 'user';
    }): void;
}
export declare function clampStatusLine(statusLine: string): string;
export declare class DshSubagentAdapter implements SubagentAdapter {
    private readonly runtime;
    private readonly coordinator;
    private readonly provider?;
    private readonly configuredProvider?;
    private readonly parentSignal;
    private readonly activations;
    private readonly idsByRole;
    constructor(runtime: SubagentRuntimeLike, coordinator: Agent, parentSignal: AbortSignal, provider?: string, configuredProvider?: string);
    get coordinatorAgent(): Agent;
    spawn(request: SubagentSpawnRequest): Promise<{
        sessionId: string;
    }>;
    sendMessage(sessionId: string, message: string): Promise<void>;
    interrupt(sessionId: string): Promise<void>;
    disposeAll(): Promise<void>;
}
export declare class FlashTeamRuntimeManager implements SlashCommandRuntime {
    private readonly ctx;
    private readonly pluginConfig?;
    private readonly sessions;
    private readonly scopeRegistry;
    private readonly workerTaskIds;
    private readonly subagentAdapters;
    private readonly disposers;
    constructor(ctx: FlashTeamPluginContext, config: FlashTeamConfig | Partial<FlashTeamConfig> | Partial<FlashTeamVolatileConfig>, scopeRegistry?: ScopeRegistry);
    private get config();
    get sessionProjections(): FlashTeamPluginContext['sessionProjections'];
    get scopeGuard(): ToolGuard;
    getSession(agent: Agent): FlashTeamRepoSession | undefined;
    resolveSessionOwnerId(agent: Agent): string;
    private requireRole;
    private bindRuntimeChild;
    ensureSession(agent: Agent): Promise<FlashTeamRepoSession>;
    registerStatusProjection(): Promise<void>;
    publishAllAgentStatuses(): Promise<void>;
    publishStatus(agent: Agent, session: FlashTeamRepoSession): Promise<void>;
    registerTools(): () => void;
    registerGuard(): () => void;
    registerHooks(): () => void;
    addDisposer(disposer: () => void | Promise<void>): void;
    dispose(): Promise<void>;
    private subagentAdapterFor;
    private createToolDefinitions;
    private requireSession;
}
export declare function apply(ctx: FlashTeamPluginContext, pluginConfig?: Partial<FlashTeamConfig> | Partial<FlashTeamVolatileConfig>, scopeRegistry?: ScopeRegistry): () => void;
export type { FlashTeamConfig, FlashTeamRepoSession, PlanTaskInput, SlashCommandRuntime, SubagentAdapter, TaskLedger, TaskRecord, VerifierVerdict, };
export { BoardEventBus } from './state/board.js';
export { DEFAULT_CONFIG, resolveConfig } from './config.js';
export { FlashTeamOrchestrator } from './roles/orchestrator.js';
export { SafeMerger } from './git/merger.js';
export { ScopeRegistry } from './gates/scope-guard.js';
export { StallWatchdog } from './gates/monitor.js';
export { StateStore } from './state/store.js';
export { WorktreeManager } from './git/worktree.js';
//# sourceMappingURL=index.d.ts.map