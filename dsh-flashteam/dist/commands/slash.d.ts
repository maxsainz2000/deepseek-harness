import type { Agent } from '@deepseek-ai/dsh-agent';
import type { CommandDefinition } from '@deepseek-ai/dsh-commands';
import type { ScopeRegistry } from '../gates/scope-guard.js';
import type { FlashTeamOrchestrator } from '../roles/orchestrator.js';
import type { BoardEventBus } from '../state/board.js';
import type { StateStore } from '../state/store.js';
import type { SafeMerger } from '../git/merger.js';
import type { StallWatchdog } from '../gates/monitor.js';
import type { WorktreeManager } from '../git/worktree.js';
import type { TurnStoppingGate } from '../gates/evidence-runner.js';
export interface FlashTeamRepoSession {
    repoRoot: string;
    store: StateStore;
    board: BoardEventBus;
    worktrees: WorktreeManager;
    merger: SafeMerger;
    watchdog: StallWatchdog;
    orchestrator: FlashTeamOrchestrator;
    scopeRegistry: ScopeRegistry;
    turnStoppingGate: TurnStoppingGate;
    coordinatorAgent?: Agent;
    ownerAgentId?: string;
}
export interface SlashCommandRuntime {
    getSession(agent: Agent): FlashTeamRepoSession | undefined;
    ensureSession(agent: Agent): Promise<FlashTeamRepoSession>;
    resolveSessionOwnerId(agent: Agent): string | undefined;
}
export declare function registerSlashCommands(ctx: {
    commands: {
        register(definition: CommandDefinition): () => void;
    };
}, runtime: SlashCommandRuntime): () => void;
//# sourceMappingURL=slash.d.ts.map