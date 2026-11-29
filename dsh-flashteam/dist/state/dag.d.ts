import type { PlanTaskInput, TaskLedger, TaskRecord } from '../types.js';
import { StateStore } from './store.js';
export declare function normalizePosixPath(inputPath: string): string;
export declare function writeScopesOverlap(scopesA: readonly string[], scopesB: readonly string[]): boolean;
export type DagValidationResult = {
    valid: true;
    topologicalOrder: string[];
} | {
    valid: false;
    errors: string[];
};
export declare function validateDag(tasks: readonly PlanTaskInput[]): DagValidationResult;
export declare function getReadyTasks(ledger: TaskLedger): TaskRecord[];
export declare function claimReadyTasks(store: StateStore, maxConcurrency: number, maxCasRetries?: number): Promise<TaskRecord[]>;
//# sourceMappingURL=dag.d.ts.map