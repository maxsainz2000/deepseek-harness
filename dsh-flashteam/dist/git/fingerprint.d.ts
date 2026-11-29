export declare function computeWtreeHash(worktreePath: string, baseCommit: string): Promise<string>;
export declare function verifyWtreeHash(worktreePath: string, baseCommit: string, expectedHash: string): Promise<{
    matches: boolean;
    actualHash: string;
}>;
//# sourceMappingURL=fingerprint.d.ts.map