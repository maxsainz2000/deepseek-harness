import type { GateReceipt, TaskLedger } from '../types.js';
export declare class CasConflictError extends Error {
    readonly expectedVersion: number;
    readonly actualVersion: number;
    constructor(expectedVersion: number, actualVersion: number);
}
export declare function atomicWriteFile(targetPath: string, content: string): Promise<void>;
export declare class StateStore {
    readonly repoRoot: string;
    readonly stateDir: string;
    readonly ledgerPath: string;
    readonly boardPath: string;
    readonly stateMdPath: string;
    readonly contextMdPath: string;
    private mutex;
    constructor(repoRoot: string);
    init(): Promise<void>;
    ledgerExists(): Promise<boolean>;
    initLedger(runId: string, integrationBranch?: string): Promise<TaskLedger>;
    readLedger(): Promise<TaskLedger>;
    updateLedgerCas(expectedVersion: number, mutator: (ledger: TaskLedger) => TaskLedger | void): Promise<TaskLedger>;
    writeBrief(taskId: string, content: string): Promise<string>;
    writeReceipt(receipt: GateReceipt): Promise<string>;
    readReceipt(relativePath: string): Promise<GateReceipt>;
    writeStateMarkdown(content: string): Promise<string>;
    readContextPredicates(): Promise<string>;
    ensureGitIgnored(): Promise<void>;
}
//# sourceMappingURL=store.d.ts.map