import type { GateReceipt, VerifierVerdict } from '../types.js';
export declare function parseContextPredicates(rawContent: string): string[];
export declare function buildCoordinatorSystemPrompt(params: {
    goal: string;
    repoRoot: string;
    contextPredicates?: string;
    existingSolutions?: readonly string[];
}): string;
export declare function buildWorkerSystemPrompt(params: {
    taskId: string;
    title: string;
    worktreePath: string;
    briefPath: string;
    writeScopes: readonly string[];
    contextPredicates?: string;
}): string;
export declare function buildWorkerRetryMessage(params: {
    taskId: string;
    round: number;
    maxRounds: number;
    verdict: VerifierVerdict;
    isFreshReplacement: boolean;
}): string;
export declare function buildVerifierSystemPrompt(params: {
    taskId: string;
    round: number;
    briefPath: string;
    briefContent: string;
    diff: string;
    receipt: GateReceipt;
    receiptPath: string;
}): string;
//# sourceMappingURL=prompts.d.ts.map