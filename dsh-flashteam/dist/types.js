import { z } from 'zod';
export const TaskStatusSchema = z.enum([
    'PENDING',
    'READY',
    'IN_PROGRESS',
    'VERIFYING',
    'REVISING',
    'MERGING',
    'DONE',
    'NEEDS_HUMAN',
    'ABORTED',
]);
export const VerifierFindingSchema = z.object({
    axis: z.enum(['spec', 'standards', 'tests']),
    severity: z.enum(['blocker', 'minor']),
    file: z.string().min(1),
    line: z.number().int().positive().optional(),
    message: z.string().min(1),
    requiredFix: z.string().min(1),
});
export const VerifierVerdictSchema = z.object({
    taskId: z.string().min(1),
    round: z.number().int().min(1),
    wtreeHash: z.string().min(1),
    decision: z.enum(['PASS', 'REVISE']),
    findings: z.array(VerifierFindingSchema),
}).refine((verdict) => verdict.decision !== 'REVISE' || verdict.findings.length >= 1, { message: 'findings must be non-empty when decision is REVISE' });
export const TaskRecordSchema = z.object({
    id: z.string().min(1).regex(/^[A-Za-z0-9_-]+$/),
    title: z.string().min(1),
    briefPath: z.string().min(1),
    dependsOn: z.array(z.string()),
    writeScopes: z.array(z.string()).min(1),
    acceptanceCriteria: z.array(z.string()).min(1),
    status: TaskStatusSchema,
    branch: z.string().optional(),
    worktreePath: z.string().optional(),
    baseCommit: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
    workerSessionId: z.string().optional(),
    reviewRound: z.number().int().min(0).max(3),
    lastReceiptPath: z.string().optional(),
    lastVerdict: VerifierVerdictSchema.optional(),
    updatedAt: z.iso.datetime(),
});
export const PlanTaskInputSchema = z.object({
    id: z.string().min(1).regex(/^[A-Za-z0-9_-]+$/),
    title: z.string().min(1),
    briefPath: z.string().min(1),
    dependsOn: z.array(z.string()),
    writeScopes: z.array(z.string()).min(1),
    acceptanceCriteria: z.array(z.string()).min(1),
});
export const TaskLedgerSchema = z.object({
    schemaVersion: z.literal(1),
    runId: z.string().min(1),
    integrationBranch: z.string().min(1),
    version: z.number().int().min(0),
    tasks: z.record(z.string(), TaskRecordSchema),
});
const namedActorSchema = (prefix) => z.string().refine((value) => value.startsWith(`${prefix}:`) && value.length > prefix.length + 1, { message: `${prefix} actor must have a non-empty id` });
export const BoardActorSchema = z.union([
    z.enum(['host', 'coordinator']),
    namedActorSchema('worker'),
    namedActorSchema('verifier'),
]);
export const BoardRecipientSchema = z.string().refine((value) => {
    const trimmed = value.trim();
    if (trimmed === '@all' || trimmed.startsWith('@all'))
        return false;
    return trimmed === 'coordinator'
        || (trimmed.startsWith('worker:') && trimmed.length > 'worker:'.length)
        || (trimmed.startsWith('verifier:') && trimmed.length > 'verifier:'.length);
}, { message: 'broadcast to @all is not allowed; address coordinator, worker:<id>, or verifier:<id>' });
export const BoardEventKindSchema = z.enum([
    'BRIEF',
    'STATUS',
    'GATE_FAIL',
    'VERDICT',
    'MERGED',
    'STALL',
    'ESCALATE',
]);
export const BoardEventSchema = z.object({
    seq: z.number().int().min(1),
    ts: z.iso.datetime(),
    from: BoardActorSchema,
    to: BoardRecipientSchema,
    kind: BoardEventKindSchema,
    taskId: z.string().optional(),
    summary: z.string().min(1).max(400),
    artifactPath: z.string().optional(),
});
export const GateReceiptSchema = z.object({
    taskId: z.string(),
    round: z.number().int().min(1),
    wtreeHash: z.string().min(1),
    verifyCommand: z.string().min(1),
    exitCode: z.number().int(),
    testsRan: z.number().int().min(0),
    durationMs: z.number().min(0),
    stdoutTail: z.string(),
    stderrTail: z.string(),
    createdAt: z.iso.datetime(),
});
//# sourceMappingURL=types.js.map