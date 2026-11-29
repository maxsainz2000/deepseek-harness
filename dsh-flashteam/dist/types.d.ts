import { z } from 'zod';
export declare const TaskStatusSchema: z.ZodEnum<{
    PENDING: "PENDING";
    READY: "READY";
    IN_PROGRESS: "IN_PROGRESS";
    VERIFYING: "VERIFYING";
    REVISING: "REVISING";
    MERGING: "MERGING";
    DONE: "DONE";
    NEEDS_HUMAN: "NEEDS_HUMAN";
    ABORTED: "ABORTED";
}>;
export type TaskStatus = z.infer<typeof TaskStatusSchema>;
export declare const VerifierFindingSchema: z.ZodObject<{
    axis: z.ZodEnum<{
        spec: "spec";
        standards: "standards";
        tests: "tests";
    }>;
    severity: z.ZodEnum<{
        blocker: "blocker";
        minor: "minor";
    }>;
    file: z.ZodString;
    line: z.ZodOptional<z.ZodNumber>;
    message: z.ZodString;
    requiredFix: z.ZodString;
}, z.core.$strip>;
export type VerifierFinding = z.infer<typeof VerifierFindingSchema>;
export declare const VerifierVerdictSchema: z.ZodObject<{
    taskId: z.ZodString;
    round: z.ZodNumber;
    wtreeHash: z.ZodString;
    decision: z.ZodEnum<{
        PASS: "PASS";
        REVISE: "REVISE";
    }>;
    findings: z.ZodArray<z.ZodObject<{
        axis: z.ZodEnum<{
            spec: "spec";
            standards: "standards";
            tests: "tests";
        }>;
        severity: z.ZodEnum<{
            blocker: "blocker";
            minor: "minor";
        }>;
        file: z.ZodString;
        line: z.ZodOptional<z.ZodNumber>;
        message: z.ZodString;
        requiredFix: z.ZodString;
    }, z.core.$strip>>;
}, z.core.$strip>;
export type VerifierVerdict = z.infer<typeof VerifierVerdictSchema>;
export declare const TaskRecordSchema: z.ZodObject<{
    id: z.ZodString;
    title: z.ZodString;
    briefPath: z.ZodString;
    dependsOn: z.ZodArray<z.ZodString>;
    writeScopes: z.ZodArray<z.ZodString>;
    acceptanceCriteria: z.ZodArray<z.ZodString>;
    status: z.ZodEnum<{
        PENDING: "PENDING";
        READY: "READY";
        IN_PROGRESS: "IN_PROGRESS";
        VERIFYING: "VERIFYING";
        REVISING: "REVISING";
        MERGING: "MERGING";
        DONE: "DONE";
        NEEDS_HUMAN: "NEEDS_HUMAN";
        ABORTED: "ABORTED";
    }>;
    branch: z.ZodOptional<z.ZodString>;
    worktreePath: z.ZodOptional<z.ZodString>;
    baseCommit: z.ZodOptional<z.ZodString>;
    workerSessionId: z.ZodOptional<z.ZodString>;
    reviewRound: z.ZodNumber;
    lastReceiptPath: z.ZodOptional<z.ZodString>;
    lastVerdict: z.ZodOptional<z.ZodObject<{
        taskId: z.ZodString;
        round: z.ZodNumber;
        wtreeHash: z.ZodString;
        decision: z.ZodEnum<{
            PASS: "PASS";
            REVISE: "REVISE";
        }>;
        findings: z.ZodArray<z.ZodObject<{
            axis: z.ZodEnum<{
                spec: "spec";
                standards: "standards";
                tests: "tests";
            }>;
            severity: z.ZodEnum<{
                blocker: "blocker";
                minor: "minor";
            }>;
            file: z.ZodString;
            line: z.ZodOptional<z.ZodNumber>;
            message: z.ZodString;
            requiredFix: z.ZodString;
        }, z.core.$strip>>;
    }, z.core.$strip>>;
    updatedAt: z.ZodISODateTime;
}, z.core.$strip>;
export type TaskRecord = z.infer<typeof TaskRecordSchema>;
export declare const PlanTaskInputSchema: z.ZodObject<{
    id: z.ZodString;
    title: z.ZodString;
    briefPath: z.ZodString;
    dependsOn: z.ZodArray<z.ZodString>;
    writeScopes: z.ZodArray<z.ZodString>;
    acceptanceCriteria: z.ZodArray<z.ZodString>;
}, z.core.$strip>;
export type PlanTaskInput = z.infer<typeof PlanTaskInputSchema>;
export declare const TaskLedgerSchema: z.ZodObject<{
    schemaVersion: z.ZodLiteral<1>;
    runId: z.ZodString;
    integrationBranch: z.ZodString;
    version: z.ZodNumber;
    tasks: z.ZodRecord<z.ZodString, z.ZodObject<{
        id: z.ZodString;
        title: z.ZodString;
        briefPath: z.ZodString;
        dependsOn: z.ZodArray<z.ZodString>;
        writeScopes: z.ZodArray<z.ZodString>;
        acceptanceCriteria: z.ZodArray<z.ZodString>;
        status: z.ZodEnum<{
            PENDING: "PENDING";
            READY: "READY";
            IN_PROGRESS: "IN_PROGRESS";
            VERIFYING: "VERIFYING";
            REVISING: "REVISING";
            MERGING: "MERGING";
            DONE: "DONE";
            NEEDS_HUMAN: "NEEDS_HUMAN";
            ABORTED: "ABORTED";
        }>;
        branch: z.ZodOptional<z.ZodString>;
        worktreePath: z.ZodOptional<z.ZodString>;
        baseCommit: z.ZodOptional<z.ZodString>;
        workerSessionId: z.ZodOptional<z.ZodString>;
        reviewRound: z.ZodNumber;
        lastReceiptPath: z.ZodOptional<z.ZodString>;
        lastVerdict: z.ZodOptional<z.ZodObject<{
            taskId: z.ZodString;
            round: z.ZodNumber;
            wtreeHash: z.ZodString;
            decision: z.ZodEnum<{
                PASS: "PASS";
                REVISE: "REVISE";
            }>;
            findings: z.ZodArray<z.ZodObject<{
                axis: z.ZodEnum<{
                    spec: "spec";
                    standards: "standards";
                    tests: "tests";
                }>;
                severity: z.ZodEnum<{
                    blocker: "blocker";
                    minor: "minor";
                }>;
                file: z.ZodString;
                line: z.ZodOptional<z.ZodNumber>;
                message: z.ZodString;
                requiredFix: z.ZodString;
            }, z.core.$strip>>;
        }, z.core.$strip>>;
        updatedAt: z.ZodISODateTime;
    }, z.core.$strip>>;
}, z.core.$strip>;
export type TaskLedger = z.infer<typeof TaskLedgerSchema>;
export declare const BoardActorSchema: z.ZodUnion<readonly [z.ZodEnum<{
    host: "host";
    coordinator: "coordinator";
}>, z.ZodType<string, unknown, z.core.$ZodTypeInternals<string, unknown>>, z.ZodType<string, unknown, z.core.$ZodTypeInternals<string, unknown>>]>;
export type BoardActor = z.infer<typeof BoardActorSchema>;
export declare const BoardRecipientSchema: z.ZodString;
export type BoardRecipient = z.infer<typeof BoardRecipientSchema>;
export declare const BoardEventKindSchema: z.ZodEnum<{
    BRIEF: "BRIEF";
    STATUS: "STATUS";
    GATE_FAIL: "GATE_FAIL";
    VERDICT: "VERDICT";
    MERGED: "MERGED";
    STALL: "STALL";
    ESCALATE: "ESCALATE";
}>;
export type BoardEventKind = z.infer<typeof BoardEventKindSchema>;
export declare const BoardEventSchema: z.ZodObject<{
    seq: z.ZodNumber;
    ts: z.ZodISODateTime;
    from: z.ZodUnion<readonly [z.ZodEnum<{
        host: "host";
        coordinator: "coordinator";
    }>, z.ZodType<string, unknown, z.core.$ZodTypeInternals<string, unknown>>, z.ZodType<string, unknown, z.core.$ZodTypeInternals<string, unknown>>]>;
    to: z.ZodString;
    kind: z.ZodEnum<{
        BRIEF: "BRIEF";
        STATUS: "STATUS";
        GATE_FAIL: "GATE_FAIL";
        VERDICT: "VERDICT";
        MERGED: "MERGED";
        STALL: "STALL";
        ESCALATE: "ESCALATE";
    }>;
    taskId: z.ZodOptional<z.ZodString>;
    summary: z.ZodString;
    artifactPath: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type BoardEvent = z.infer<typeof BoardEventSchema>;
export declare const GateReceiptSchema: z.ZodObject<{
    taskId: z.ZodString;
    round: z.ZodNumber;
    wtreeHash: z.ZodString;
    verifyCommand: z.ZodString;
    exitCode: z.ZodNumber;
    testsRan: z.ZodNumber;
    durationMs: z.ZodNumber;
    stdoutTail: z.ZodString;
    stderrTail: z.ZodString;
    createdAt: z.ZodISODateTime;
}, z.core.$strip>;
export type GateReceipt = z.infer<typeof GateReceiptSchema>;
export interface FlashTeamConfig {
    model: string;
    verifierModel: string;
    subagentProvider: string;
    maxConcurrency: number;
    maxReviewRounds: number;
    workerStallSec: number;
    verifyCommand: string;
    testCountRegex: string;
    autoMerge: boolean;
}
//# sourceMappingURL=types.d.ts.map