import type { UserMessage } from '@deepseek-ai/dsh-session';
import type { BoardEventBus } from '../state/board.js';
import type { StateStore } from '../state/store.js';
import type { FlashTeamConfig, GateReceipt } from '../types.js';
export interface DetectedVerifyCommand {
    command: string;
    testCountRegex: string;
    source: 'configured' | 'dotnet' | 'pnpm' | 'pytest' | 'fallback';
}
export declare function detectVerifyCommand(worktreePath: string, configuredCommand: string, configuredRegex: string): Promise<DetectedVerifyCommand>;
export declare function truncateTailLines(output: string, maxLines?: number): string;
export declare function parseTestsRan(stdout: string, stderr: string, testCountRegex: string): number;
export interface CommandExecResult {
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
}
export type CommandExecutor = (command: string, cwd: string, signal?: AbortSignal) => Promise<CommandExecResult>;
export type WorktreeHasher = (worktreePath: string, baseCommit: string) => Promise<string>;
export declare function defaultCommandExecutor(command: string, cwd: string, signal?: AbortSignal): Promise<CommandExecResult>;
export interface RunEvidenceGateInput {
    taskId: string;
    round: number;
    worktreePath: string;
    baseCommit: string;
    config: Pick<FlashTeamConfig, 'verifyCommand' | 'testCountRegex'>;
    store: StateStore;
    computeWtreeHash: WorktreeHasher;
    execCommand?: CommandExecutor;
    signal?: AbortSignal;
}
export type EvidenceGateResult = {
    passed: true;
    receipt: GateReceipt;
    receiptPath: string;
} | {
    passed: false;
    failureKind: 'NON_ZERO_EXIT' | 'ZERO_RUN';
    receipt: GateReceipt;
    receiptPath: string;
    feedback: string;
};
export declare function runEvidenceGate(input: RunEvidenceGateInput): Promise<EvidenceGateResult>;
export declare function verifyReceiptFreshness(receipt: GateReceipt, worktreePath: string, baseCommit: string, computeWtreeHash: WorktreeHasher): Promise<{
    valid: boolean;
    actualHash: string;
}>;
export interface SteerableAgent {
    readonly id: string;
    steer(message: UserMessage): void;
}
export interface TurnStoppingGateOptions {
    store: StateStore;
    board: BoardEventBus;
    resolveWorkerTask: (sessionId: string) => Promise<{
        taskId: string;
        round: number;
        worktreePath: string;
        baseCommit: string;
    } | undefined>;
    getConfig: () => Pick<FlashTeamConfig, 'verifyCommand' | 'testCountRegex'>;
    computeWtreeHash: WorktreeHasher;
    execCommand?: CommandExecutor;
    maxLocalFixAttempts?: number;
    onGatePassed?: (event: {
        taskId: string;
        sessionId: string;
        receipt: GateReceipt;
        receiptPath: string;
    }) => Promise<void> | void;
    onGateExhausted?: (event: {
        taskId: string;
        sessionId: string;
        result: Extract<EvidenceGateResult, {
            passed: false;
        }>;
    }) => Promise<void> | void;
}
export declare class TurnStoppingGate {
    private readonly options;
    private readonly attempts;
    private readonly maxLocalFixAttempts;
    constructor(options: TurnStoppingGateOptions);
    handleTurnStopping(payload: {
        agent: SteerableAgent;
        turn: number;
        signal?: AbortSignal;
    }): Promise<EvidenceGateResult | undefined>;
    resetAttempts(taskId: string): void;
    getAttempts(taskId: string): number;
}
//# sourceMappingURL=evidence-runner.d.ts.map