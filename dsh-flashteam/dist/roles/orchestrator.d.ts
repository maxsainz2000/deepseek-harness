import type { CommandExecutor, EvidenceGateResult, WorktreeHasher } from '../gates/evidence-runner.js';
import { TurnStoppingGate } from '../gates/evidence-runner.js';
import type { ScopeRegistry } from '../gates/scope-guard.js';
import { StallWatchdog } from '../gates/monitor.js';
import { SafeMerger } from '../git/merger.js';
import type { WorktreeManager } from '../git/worktree.js';
import type { BoardEventBus } from '../state/board.js';
import type { StateStore } from '../state/store.js';
import type { FlashTeamConfig, PlanTaskInput, TaskLedger, TaskRecord } from '../types.js';
import type { SubagentAdapter } from './verifier.js';
export type { SubagentAdapter, SubagentSpawnRequest, SubagentSpawnResult } from './verifier.js';
export type EscalationAction = 'retry_fresh' | 'abort' | 'mark_done';
export interface OrchestratorOptions {
    repoRoot: string;
    store: StateStore;
    board: BoardEventBus;
    worktrees: WorktreeManager;
    merger: SafeMerger;
    scopeRegistry: ScopeRegistry;
    watchdog: StallWatchdog;
    subagents: SubagentAdapter;
    getConfig: () => FlashTeamConfig;
    execCommand?: CommandExecutor;
    computeWtreeHash?: WorktreeHasher;
    now?: () => Date;
}
export declare class FlashTeamOrchestrator {
    private readonly options;
    private readonly verifierDispatcher;
    private readonly computeWtreeHash;
    private readonly now;
    private readonly workerSessions;
    private readonly failureRecords;
    private mergeQueue;
    private runId;
    private solutionsWritten;
    constructor(options: OrchestratorOptions);
    startRun(goal: string, runId?: string): Promise<TaskLedger>;
    submitPlan(tasks: readonly PlanTaskInput[], briefs?: Record<string, string>): Promise<{
        ledger: TaskLedger;
        topologicalOrder: string[];
    }>;
    scheduleWave(): Promise<TaskRecord[]>;
    handleWorkerComplete(taskId: string, sessionId?: string): Promise<EvidenceGateResult>;
    handleVerdict(rawVerdict: unknown, verifierSessionId?: string): Promise<TaskRecord>;
    resolveEscalation(taskId: string, action: EscalationAction, guidance?: string): Promise<TaskRecord>;
    abortRun(): Promise<void>;
    createTurnStoppingGate(maxLocalFixAttempts?: number): TurnStoppingGate;
    hasVerifierSession(sessionId: string): boolean;
    updateStateMarkdown(note?: string): Promise<string>;
    writeSolutionsIfSettled(): Promise<string | undefined>;
    getStatusSummary(): Promise<string>;
    private getStatusSummaryFromLedger;
    private isSettledTask;
    private isBlockedByFailure;
    private formatFinding;
    private currentTask;
    private mutateTaskCas;
    private spawnWorker;
    private replaceWorkerFresh;
    private detachWorker;
    private advanceToVerification;
    private escalateTask;
    private enqueueMerge;
    private mergeVerifiedTask;
    private pathExists;
}
//# sourceMappingURL=orchestrator.d.ts.map