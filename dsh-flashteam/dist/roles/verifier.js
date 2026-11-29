import { VerifierVerdictSchema } from '../types.js';
import { buildVerifierSystemPrompt } from './prompts.js';
export class VerdictValidationError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'VerdictValidationError';
        this.code = code;
    }
}
export function validateVerifierVerdict(rawVerdict, expectedReceipt) {
    const parsed = VerifierVerdictSchema.safeParse(rawVerdict);
    if (!parsed.success) {
        throw new VerdictValidationError('SCHEMA_INVALID', `Invalid verifier verdict: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`);
    }
    const verdict = parsed.data;
    if (verdict.taskId !== expectedReceipt.taskId) {
        throw new VerdictValidationError('TASK_MISMATCH', `Verdict task ${verdict.taskId} does not match receipt task ${expectedReceipt.taskId}`);
    }
    if (verdict.round !== expectedReceipt.round) {
        throw new VerdictValidationError('ROUND_MISMATCH', `Verdict round ${verdict.round} does not match receipt round ${expectedReceipt.round}`);
    }
    if (verdict.wtreeHash !== expectedReceipt.wtreeHash) {
        throw new VerdictValidationError('HASH_MISMATCH', `Verdict worktree hash ${verdict.wtreeHash} does not match receipt hash ${expectedReceipt.wtreeHash}`);
    }
    if (verdict.decision === 'PASS'
        && (expectedReceipt.exitCode !== 0 || expectedReceipt.testsRan <= 0)) {
        throw new VerdictValidationError('RECEIPT_FAILED', 'Cannot PASS a task whose deterministic gate did not exit cleanly with tests run');
    }
    return verdict;
}
export class VerifierDispatcher {
    repoRoot;
    scopeRegistry;
    subagents;
    pending = new Map();
    sessionToTask = new Map();
    reservedSessionIds = new Set();
    nextSessionCounter = 0;
    constructor(options) {
        this.repoRoot = options.repoRoot;
        this.scopeRegistry = options.scopeRegistry;
        this.subagents = options.subagents;
    }
    async dispatch(params) {
        const bundle = {
            taskId: params.task.id,
            round: params.receipt.round,
            briefPath: `.flashteam/briefs/${params.task.id}.md`,
            briefContent: params.briefContent,
            diff: params.diff,
            receipt: params.receipt,
            receiptPath: params.receiptPath,
        };
        const pending = {
            taskId: params.task.id,
            receipt: params.receipt,
            receiptPath: params.receiptPath,
            sessionIds: new Set(),
            completed: false,
        };
        const worktreePath = params.task.worktreePath ?? this.repoRoot;
        const model = params.verifierModel === '' ? undefined : params.verifierModel;
        this.pending.set(params.task.id, pending);
        const spawnResult = await this.subagents.spawn({
            role: 'verifier',
            taskId: params.task.id,
            round: params.receipt.round,
            ...(model === undefined ? {} : { model }),
            cwd: worktreePath,
            systemPrompt: buildVerifierSystemPrompt(bundle),
            initialMessage: `Review task ${params.task.id} round ${params.receipt.round} using only the attached evidence. Submit via ft_verdict_submit.`,
            freshContext: true,
        });
        this.nextSessionCounter += 1;
        const sessionId = spawnResult.sessionId || `verifier:${params.task.id}:${this.nextSessionCounter}`;
        this.reservedSessionIds.delete(sessionId);
        pending.sessionIds.add(sessionId);
        this.sessionToTask.set(sessionId, params.task.id);
        if (!pending.completed) {
            this.scopeRegistry.bind(sessionId, {
                role: 'verifier',
                taskId: params.task.id,
                repoRoot: this.repoRoot,
                worktreePath,
            });
        }
        return { sessionId, bundle };
    }
    submitVerdict(rawVerdict, sessionId) {
        const taskIdFromVerdict = extractTaskId(rawVerdict);
        const resolvedTaskId = sessionId === undefined
            ? taskIdFromVerdict
            : this.sessionToTask.get(sessionId) ?? taskIdFromVerdict;
        const pending = resolvedTaskId === undefined
            ? undefined
            : this.pending.get(resolvedTaskId);
        if (pending === undefined) {
            throw new VerdictValidationError('NO_PENDING_VERIFICATION', 'No pending verification exists for this verifier session');
        }
        const verdict = validateVerifierVerdict(rawVerdict, pending.receipt);
        for (const trackedSessionId of pending.sessionIds) {
            this.scopeRegistry.unbind(trackedSessionId);
            this.sessionToTask.delete(trackedSessionId);
        }
        this.pending.delete(pending.taskId);
        pending.completed = true;
        return verdict;
    }
    async cancel(taskId) {
        const pending = this.pending.get(taskId);
        if (pending === undefined)
            return;
        for (const sessionId of pending.sessionIds) {
            await this.subagents.interrupt(sessionId);
            this.scopeRegistry.unbind(sessionId);
            this.sessionToTask.delete(sessionId);
        }
        this.pending.delete(taskId);
    }
    async cancelAll() {
        for (const taskId of [...this.pending.keys()])
            await this.cancel(taskId);
    }
    reserveSession(sessionId, taskId) {
        if (sessionId.trim().length === 0)
            return;
        this.reservedSessionIds.add(sessionId);
        this.sessionToTask.set(sessionId, taskId);
    }
    hasVerifierSession(sessionId) {
        return this.sessionToTask.has(sessionId);
    }
}
function extractTaskId(rawVerdict) {
    if (typeof rawVerdict !== 'object' || rawVerdict === null)
        return undefined;
    const value = rawVerdict.taskId;
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
//# sourceMappingURL=verifier.js.map