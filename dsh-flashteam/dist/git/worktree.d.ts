export interface GitCommandResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}
export declare function runGit(args: readonly string[], cwd: string, options?: {
    allowNonZero?: boolean;
    signal?: AbortSignal;
}): Promise<GitCommandResult>;
export declare function withWindowsRetry<Result>(operation: () => Promise<Result>, delaysMs?: readonly number[]): Promise<Result>;
export interface WorktreeInfo {
    path: string;
    head: string;
    branch?: string;
}
export interface CreatedWorktree {
    taskId: string;
    worktreePath: string;
    branch: string;
    baseCommit: string;
}
export declare class WorktreeManager {
    readonly repoRoot: string;
    readonly integrationBranch: string;
    constructor(repoRoot: string, integrationBranch?: string);
    getCurrentBranch(cwd?: string): Promise<string>;
    getHeadCommit(cwd?: string): Promise<string>;
    branchExists(branch: string): Promise<boolean>;
    ensureIntegrationBranch(baseRef?: string): Promise<string>;
    worktreePathFor(taskId: string): string;
    branchFor(taskId: string): string;
    createWorktree(taskId: string): Promise<CreatedWorktree>;
    removeWorktree(taskId: string, options?: {
        deleteBranch?: boolean;
    }): Promise<void>;
    listWorktrees(): Promise<WorktreeInfo[]>;
    pruneAllFlashTeamWorktrees(options?: {
        deleteBranches?: boolean;
    }): Promise<void>;
    getTaskDiff(worktreePath: string, baseCommit: string): Promise<string>;
}
//# sourceMappingURL=worktree.d.ts.map