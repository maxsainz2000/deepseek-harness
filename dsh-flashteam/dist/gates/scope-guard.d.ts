import type { ToolGuard } from '@deepseek-ai/dsh-tools';
export type AgentRoleBinding = {
    role: 'coordinator';
    repoRoot: string;
    sessionOwnerId?: string;
} | {
    role: 'worker';
    taskId: string;
    repoRoot: string;
    worktreePath: string;
    writeScopes: string[];
    sessionOwnerId?: string;
} | {
    role: 'verifier';
    taskId: string;
    repoRoot: string;
    worktreePath: string;
    sessionOwnerId?: string;
};
export interface GuardEvaluationInput {
    toolName: string;
    args: unknown;
    binding: AgentRoleBinding;
}
export interface GuardEvaluationResult {
    allowed: boolean;
    reason?: string;
    code?: string;
}
export declare function normalizeGuardPath(targetPath: string, baseDir: string): {
    relativePosixPath: string;
    escapesBase: boolean;
};
export declare function matchesWriteScopes(relativePosixPath: string, writeScopes: readonly string[]): boolean;
export declare function extractTargetPaths(args: unknown): string[];
export declare function evaluateScopeGuard(input: GuardEvaluationInput): GuardEvaluationResult;
export declare class ScopeRegistry {
    private readonly bindings;
    private readonly sessionOwners;
    bind(sessionId: string, binding: AgentRoleBinding): void;
    bindSessionOwner(childSessionId: string, ownerSessionId: string): void;
    getSessionOwner(sessionId: string): string | undefined;
    getOwnerBinding(sessionId: string): AgentRoleBinding | undefined;
    getAgentRole(sessionId: string): AgentRoleBinding | undefined;
    unbind(sessionId: string): void;
    get(sessionId: string): AgentRoleBinding | undefined;
    list(): Array<[string, AgentRoleBinding]>;
    createToolGuard(): ToolGuard;
}
//# sourceMappingURL=scope-guard.d.ts.map