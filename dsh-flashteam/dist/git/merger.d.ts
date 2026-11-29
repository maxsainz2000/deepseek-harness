export interface MergeConflictCheck {
    hasConflict: boolean;
    treeHash?: string;
    conflictFiles: string[];
    rawOutput: string;
}
export interface MergeTaskRequest {
    taskId: string;
    branch: string;
    worktreePath: string;
    baseCommit: string;
    expectedWtreeHash: string;
    commitMessage?: string;
}
export type PostMergeVerifier = (mergeDir: string) => Promise<{
    passed: boolean;
    output: string;
}>;
export type MergeOutcome = {
    status: 'MERGED';
    commitSha: string;
    integrationBranch: string;
} | {
    status: 'DRIFT_REJECTED';
    expectedHash: string;
    actualHash: string;
    reason: string;
} | {
    status: 'CONFLICT';
    conflictFiles: string[];
    rawOutput: string;
} | {
    status: 'ROLLBACK_TEST_FAILED';
    output: string;
    restoredCommit: string;
};
export declare class SafeMerger {
    readonly repoRoot: string;
    readonly integrationBranch: string;
    constructor(repoRoot: string, integrationBranch?: string);
    checkMergeConflict(branch: string): Promise<MergeConflictCheck>;
    mergeTask(request: MergeTaskRequest, verifyPostMerge?: PostMergeVerifier): Promise<MergeOutcome>;
    private mergeInDirectory;
    private removeMergeWorktree;
}
//# sourceMappingURL=merger.d.ts.map