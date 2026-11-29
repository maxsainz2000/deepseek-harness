import type { GateReceipt, VerifierVerdict } from '../types.js';
import type { ScopeRegistry } from '../gates/scope-guard.js';
export interface SubagentSpawnRequest {
    role: 'worker' | 'verifier';
    taskId: string;
    round: number;
    model?: string;
    cwd: string;
    systemPrompt: string;
    initialMessage: string;
    freshContext: true;
}
export interface SubagentSpawnResult {
    sessionId: string;
}
export interface SubagentAdapter {
    spawn(request: SubagentSpawnRequest): Promise<SubagentSpawnResult>;
    sendMessage(sessionId: string, message: string): Promise<void>;
    interrupt(sessionId: string): Promise<void> | void;
}
export type VerdictValidationErrorCode = 'SCHEMA_INVALID' | 'TASK_MISMATCH' | 'ROUND_MISMATCH' | 'HASH_MISMATCH' | 'RECEIPT_FAILED' | 'NO_PENDING_VERIFICATION';
export declare class VerdictValidationError extends Error {
    readonly code: VerdictValidationErrorCode;
    constructor(code: VerdictValidationErrorCode, message: string);
}
export interface VerifierContextBundle {
    taskId: string;
    round: number;
    briefPath: string;
    briefContent: string;
    diff: string;
    receipt: GateReceipt;
    receiptPath: string;
}
export declare function validateVerifierVerdict(rawVerdict: unknown, expectedReceipt: GateReceipt): VerifierVerdict;
export interface VerifierDispatcherOptions {
    repoRoot: string;
    scopeRegistry: ScopeRegistry;
    subagents: SubagentAdapter;
}
export interface DispatchVerifierParams {
    task: {
        id: string;
        worktreePath?: string;
    };
    receipt: GateReceipt;
    receiptPath: string;
    diff: string;
    briefContent: string;
    verifierModel?: string;
}
export declare class VerifierDispatcher {
    private readonly repoRoot;
    private readonly scopeRegistry;
    private readonly subagents;
    private readonly pending;
    private readonly sessionToTask;
    private readonly reservedSessionIds;
    private nextSessionCounter;
    constructor(options: VerifierDispatcherOptions);
    dispatch(params: DispatchVerifierParams): Promise<{
        sessionId: string;
        bundle: VerifierContextBundle;
    }>;
    submitVerdict(rawVerdict: unknown, sessionId?: string): VerifierVerdict;
    cancel(taskId: string): Promise<void>;
    cancelAll(): Promise<void>;
    reserveSession(sessionId: string, taskId: string): void;
    hasVerifierSession(sessionId: string): boolean;
}
//# sourceMappingURL=verifier.d.ts.map