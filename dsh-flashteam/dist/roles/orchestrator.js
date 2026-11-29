import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { defaultCommandExecutor, detectVerifyCommand, parseTestsRan, runEvidenceGate, TurnStoppingGate, } from '../gates/evidence-runner.js';
import { computeWtreeHash as defaultComputeWtreeHash } from '../git/fingerprint.js';
import { claimReadyTasks, validateDag } from '../state/dag.js';
import { atomicWriteFile, CasConflictError } from '../state/store.js';
import { PlanTaskInputSchema } from '../types.js';
import { buildWorkerRetryMessage, buildWorkerSystemPrompt, } from './prompts.js';
import { VerifierDispatcher } from './verifier.js';
const TERMINAL_STATUSES = new Set(['DONE', 'NEEDS_HUMAN', 'ABORTED']);
const FAILED_STATUSES = new Set(['NEEDS_HUMAN', 'ABORTED']);
const VERIFYING_STATUSES = new Set(['VERIFYING', 'REVISING', 'MERGING']);
function toPosixPath(value) {
    return value.split(path.sep).join('/');
}
function slugify(value) {
    return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'run';
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
export class FlashTeamOrchestrator {
    options;
    verifierDispatcher;
    computeWtreeHash;
    now;
    workerSessions = new Map();
    failureRecords = [];
    mergeQueue = Promise.resolve();
    runId = '';
    solutionsWritten = false;
    constructor(options) {
        this.options = options;
        this.computeWtreeHash = options.computeWtreeHash ?? defaultComputeWtreeHash;
        this.now = options.now ?? (() => new Date());
        this.verifierDispatcher = new VerifierDispatcher({
            repoRoot: options.repoRoot,
            scopeRegistry: options.scopeRegistry,
            subagents: options.subagents,
        });
    }
    async startRun(goal, runId) {
        const resolvedRunId = runId ?? `${this.now().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}`;
        this.runId = resolvedRunId;
        this.solutionsWritten = false;
        this.failureRecords.length = 0;
        this.workerSessions.clear();
        this.mergeQueue = Promise.resolve();
        await this.options.store.init();
        await this.options.store.ensureGitIgnored();
        await this.options.worktrees.ensureIntegrationBranch();
        const ledger = await this.options.store.initLedger(resolvedRunId, this.options.worktrees.integrationBranch);
        await this.updateStateMarkdown(`FlashTeam run ${resolvedRunId} started for goal: ${goal}`);
        return ledger;
    }
    async submitPlan(tasks, briefs = {}) {
        const parsedTasks = tasks.map((task) => PlanTaskInputSchema.parse(task));
        const validation = validateDag(parsedTasks);
        if (!validation.valid) {
            throw new Error(`Invalid FlashTeam plan: ${validation.errors.join('; ')}`);
        }
        let ledger = await this.options.store.readLedger();
        for (const task of parsedTasks) {
            const content = briefs[task.id];
            if (content === undefined)
                continue;
            task.briefPath = await this.options.store.writeBrief(task.id, content);
        }
        const updatedAt = this.now().toISOString();
        ledger = await this.options.store.updateLedgerCas(ledger.version, (draft) => {
            for (const task of parsedTasks) {
                draft.tasks[task.id] = {
                    ...task,
                    status: task.dependsOn.length === 0 ? 'READY' : 'PENDING',
                    reviewRound: 0,
                    updatedAt,
                };
            }
        });
        await this.options.board.publish({
            from: 'coordinator',
            to: 'coordinator',
            kind: 'BRIEF',
            summary: `Plan accepted with ${parsedTasks.length} task briefs`,
        });
        await this.updateStateMarkdown();
        await this.scheduleWave();
        return { ledger, topologicalOrder: validation.topologicalOrder };
    }
    async scheduleWave() {
        const config = this.options.getConfig();
        const claimed = await claimReadyTasks(this.options.store, config.maxConcurrency);
        for (const task of claimed) {
            const created = await this.options.worktrees.createWorktree(task.id);
            const prepared = await this.mutateTaskCas(task.id, (draft) => {
                draft.branch = created.branch;
                draft.worktreePath = created.worktreePath;
                draft.baseCommit = created.baseCommit;
                draft.status = 'IN_PROGRESS';
                draft.updatedAt = this.now().toISOString();
            });
            await this.spawnWorker(prepared, 1);
        }
        if (claimed.length > 0)
            await this.updateStateMarkdown();
        return claimed;
    }
    async handleWorkerComplete(taskId, sessionId) {
        const ledger = await this.options.store.readLedger();
        const task = ledger.tasks[taskId];
        if (task === undefined)
            throw new Error(`Unknown task: ${taskId}`);
        if (sessionId !== undefined && task.workerSessionId !== sessionId) {
            throw new Error(`Worker session ${sessionId} does not own task ${taskId}`);
        }
        if (task.worktreePath === undefined || task.baseCommit === undefined) {
            throw new Error(`Task ${taskId} has no prepared worktree`);
        }
        const result = await runEvidenceGate({
            taskId,
            round: task.reviewRound + 1,
            worktreePath: task.worktreePath,
            baseCommit: task.baseCommit,
            config: this.options.getConfig(),
            store: this.options.store,
            computeWtreeHash: this.computeWtreeHash,
            execCommand: this.options.execCommand,
        });
        if (!result.passed) {
            this.failureRecords.push({
                taskId,
                kind: result.failureKind,
                detail: result.feedback,
            });
            await this.options.board.publish({
                from: 'host',
                to: 'coordinator',
                kind: 'GATE_FAIL',
                taskId,
                summary: result.feedback.slice(0, 400),
                artifactPath: result.receiptPath,
            });
            this.options.watchdog.heartbeat(taskId);
            return result;
        }
        await this.advanceToVerification(taskId, result.receipt, result.receiptPath);
        return result;
    }
    async handleVerdict(rawVerdict, verifierSessionId) {
        const verdict = this.verifierDispatcher.submitVerdict(rawVerdict, verifierSessionId);
        const config = this.options.getConfig();
        await this.options.board.publish({
            from: `verifier:${verdict.taskId}`,
            to: 'coordinator',
            kind: 'VERDICT',
            taskId: verdict.taskId,
            summary: `Verifier ${verdict.decision} on round ${verdict.round} for ${verdict.taskId}`,
        });
        let task = await this.mutateTaskCas(verdict.taskId, (draft) => {
            draft.lastVerdict = verdict;
        });
        if (verdict.decision === 'REVISE') {
            this.failureRecords.push({
                taskId: verdict.taskId,
                kind: `REVISE_ROUND_${verdict.round}`,
                detail: verdict.findings.map((finding) => this.formatFinding(finding)).join('\n'),
                findings: verdict.findings,
            });
            if (verdict.round >= config.maxReviewRounds) {
                task = await this.escalateTask(verdict.taskId, 'Verifier exhausted review rounds');
                return task;
            }
            const nextRound = verdict.round + 1;
            task = await this.mutateTaskCas(verdict.taskId, (draft) => {
                draft.status = 'REVISING';
                draft.updatedAt = this.now().toISOString();
            });
            if (nextRound === 3) {
                await this.replaceWorkerFresh(task, nextRound, verdict);
            }
            else {
                const workerSessionId = task.workerSessionId;
                if (workerSessionId === undefined) {
                    task = await this.escalateTask(verdict.taskId, 'No active worker session to resume');
                    return task;
                }
                await this.options.subagents.sendMessage(workerSessionId, buildWorkerRetryMessage({
                    taskId: verdict.taskId,
                    round: verdict.round,
                    maxRounds: config.maxReviewRounds,
                    verdict,
                    isFreshReplacement: false,
                }));
                this.options.watchdog.track(verdict.taskId, workerSessionId);
            }
            await this.updateStateMarkdown();
            return task;
        }
        task = await this.mutateTaskCas(verdict.taskId, (draft) => {
            draft.updatedAt = this.now().toISOString();
        });
        if (config.autoMerge) {
            await this.enqueueMerge(async () => {
                await this.mergeVerifiedTask(task);
            });
        }
        await this.updateStateMarkdown();
        return await this.currentTask(verdict.taskId);
    }
    async resolveEscalation(taskId, action, guidance) {
        const ledger = await this.options.store.readLedger();
        const task = ledger.tasks[taskId];
        if (task === undefined)
            throw new Error(`Unknown task: ${taskId}`);
        if (action === 'retry_fresh') {
            this.solutionsWritten = false;
            await this.detachWorker(task);
            await this.verifierDispatcher.cancel(taskId);
            let created;
            if (task.worktreePath !== undefined && await this.pathExists(task.worktreePath)) {
                created = {
                    taskId,
                    worktreePath: task.worktreePath,
                    branch: task.branch ?? this.options.worktrees.branchFor(taskId),
                    baseCommit: task.baseCommit ?? await this.options.worktrees.getHeadCommit(),
                };
            }
            else {
                await this.options.worktrees.removeWorktree(taskId, { deleteBranch: true });
                created = await this.options.worktrees.createWorktree(taskId);
            }
            const prepared = await this.mutateTaskCas(taskId, (draft) => {
                draft.status = 'IN_PROGRESS';
                draft.branch = created.branch;
                draft.worktreePath = created.worktreePath;
                draft.baseCommit = created.baseCommit;
                draft.reviewRound = 0;
                draft.lastVerdict = undefined;
                draft.updatedAt = this.now().toISOString();
            });
            await this.spawnWorker(prepared, 1, guidance);
            await this.updateStateMarkdown();
            return await this.currentTask(taskId);
        }
        await this.detachWorker(task);
        await this.verifierDispatcher.cancel(taskId);
        if (action === 'abort') {
            const updated = await this.mutateTaskCas(taskId, (draft) => {
                draft.status = 'ABORTED';
                draft.updatedAt = this.now().toISOString();
            });
            if (task.worktreePath !== undefined || task.branch !== undefined) {
                await this.options.worktrees.removeWorktree(taskId, { deleteBranch: true });
            }
            await this.updateStateMarkdown();
            return updated;
        }
        const updated = await this.mutateTaskCas(taskId, (draft) => {
            draft.status = 'DONE';
            draft.updatedAt = this.now().toISOString();
        });
        await this.options.worktrees.removeWorktree(taskId, { deleteBranch: true });
        await this.updateStateMarkdown();
        await this.scheduleWave();
        await this.writeSolutionsIfSettled();
        return updated;
    }
    async abortRun() {
        this.options.watchdog.stopAll();
        await this.verifierDispatcher.cancelAll();
        for (const sessionId of [...this.workerSessions.keys()]) {
            await this.options.subagents.interrupt(sessionId);
        }
        for (const [sessionId] of this.options.scopeRegistry.list()) {
            this.options.scopeRegistry.unbind(sessionId);
        }
        this.workerSessions.clear();
        await this.options.worktrees.pruneAllFlashTeamWorktrees({ deleteBranches: true });
        const ledger = await this.options.store.readLedger();
        const updatedAt = this.now().toISOString();
        await this.options.store.updateLedgerCas(ledger.version, (draft) => {
            for (const task of Object.values(draft.tasks)) {
                if (task.status === 'DONE')
                    continue;
                task.status = 'ABORTED';
                task.updatedAt = updatedAt;
            }
        });
        await this.updateStateMarkdown();
    }
    createTurnStoppingGate(maxLocalFixAttempts) {
        return new TurnStoppingGate({
            store: this.options.store,
            board: this.options.board,
            getConfig: this.options.getConfig,
            computeWtreeHash: this.computeWtreeHash,
            execCommand: this.options.execCommand,
            maxLocalFixAttempts,
            resolveWorkerTask: async (sessionId) => {
                const ledger = await this.options.store.readLedger();
                const task = Object.values(ledger.tasks).find((candidate) => candidate.workerSessionId === sessionId
                    && (candidate.status === 'IN_PROGRESS' || candidate.status === 'REVISING'));
                if (task === undefined || task.worktreePath === undefined || task.baseCommit === undefined) {
                    return undefined;
                }
                return {
                    taskId: task.id,
                    round: task.reviewRound + 1,
                    worktreePath: task.worktreePath,
                    baseCommit: task.baseCommit,
                };
            },
            onGatePassed: async (event) => {
                await this.advanceToVerification(event.taskId, event.receipt, event.receiptPath);
            },
            onGateExhausted: async (event) => {
                await this.escalateTask(event.taskId, 'Local fix attempts exhausted');
            },
        });
    }
    hasVerifierSession(sessionId) {
        return this.verifierDispatcher.hasVerifierSession(sessionId);
    }
    async updateStateMarkdown(note) {
        const ledger = await this.options.store.readLedger();
        const lines = [
            '# FlashTeam State',
            '',
            `Run: ${ledger.runId || this.runId}`,
            `Integration branch: ${ledger.integrationBranch}`,
            `Updated: ${this.now().toISOString()}`,
            '',
            ...(note === undefined ? [] : [`Note: ${note}`, '']),
            '| Task | Title | Status | Round |',
            '| --- | --- | --- | --- |',
            ...Object.values(ledger.tasks)
                .sort((left, right) => left.id.localeCompare(right.id))
                .map((task) => `| ${task.id} | ${task.title} | ${task.status} | ${task.reviewRound} |`),
            '',
            this.getStatusSummaryFromLedger(ledger),
            '',
        ];
        return await this.options.store.writeStateMarkdown(lines.join('\n'));
    }
    async writeSolutionsIfSettled() {
        if (this.solutionsWritten)
            return undefined;
        const ledger = await this.options.store.readLedger();
        const tasks = Object.values(ledger.tasks);
        if (tasks.length === 0)
            return undefined;
        const hadRevisionOrFailure = this.failureRecords.length > 0 || tasks.some((task) => task.lastVerdict?.decision === 'REVISE' || FAILED_STATUSES.has(task.status));
        if (!hadRevisionOrFailure)
            return undefined;
        const settled = tasks.every((task) => this.isSettledTask(task, ledger, new Set()));
        if (!settled)
            return undefined;
        const slug = slugify(ledger.runId || this.runId);
        const date = this.now().toISOString().slice(0, 10);
        const relativePath = path.posix.join('docs', 'solutions', `${date}-${slug}.md`);
        const sections = [
            `# FlashTeam Solutions — ${ledger.runId || this.runId}`,
            '',
            '## Findings',
            '',
            ...(this.failureRecords.length === 0
                ? ['- No recorded failures.']
                : this.failureRecords.map((record) => [
                    `### ${record.taskId} — ${record.kind}`,
                    '',
                    record.detail,
                    '',
                ]).flat()),
            '## Outcomes',
            '',
            ...tasks.map((task) => `- ${task.id}: ${task.status}`),
            '',
        ];
        await atomicWriteFile(path.join(this.options.repoRoot, relativePath), sections.join('\n'));
        this.solutionsWritten = true;
        return relativePath;
    }
    async getStatusSummary() {
        const ledger = await this.options.store.readLedger();
        return this.getStatusSummaryFromLedger(ledger);
    }
    getStatusSummaryFromLedger(ledger) {
        const tasks = Object.values(ledger.tasks);
        const done = tasks.filter((task) => task.status === 'DONE').length;
        const verifying = tasks.filter((task) => VERIFYING_STATUSES.has(task.status)).length;
        const blocked = tasks.filter((task) => task.status === 'NEEDS_HUMAN' || task.status === 'ABORTED').length;
        return `FlashTeam · ${done}/${tasks.length} done · ${verifying} verifying · ${blocked} blocked`;
    }
    isSettledTask(task, ledger, visiting) {
        if (TERMINAL_STATUSES.has(task.status))
            return true;
        if (task.status !== 'PENDING' && task.status !== 'READY')
            return false;
        return this.isBlockedByFailure(task, ledger, visiting);
    }
    isBlockedByFailure(task, ledger, visiting) {
        if (visiting.has(task.id))
            return false;
        const nextVisiting = new Set(visiting);
        nextVisiting.add(task.id);
        return task.dependsOn.some((dependency) => {
            const ancestor = ledger.tasks[dependency];
            if (ancestor === undefined)
                return false;
            if (FAILED_STATUSES.has(ancestor.status))
                return true;
            return this.isBlockedByFailure(ancestor, ledger, nextVisiting);
        });
    }
    formatFinding(finding) {
        const location = finding.line === undefined
            ? finding.file
            : `${finding.file}:${finding.line}`;
        return `[${finding.severity}] (${finding.axis}) ${location} — ${finding.message} | Required fix: ${finding.requiredFix}`;
    }
    async currentTask(taskId) {
        const ledger = await this.options.store.readLedger();
        const task = ledger.tasks[taskId];
        if (task === undefined)
            throw new Error(`Unknown task: ${taskId}`);
        return task;
    }
    async mutateTaskCas(taskId, mutator, maxRetries = 5) {
        for (let attempt = 0; attempt < maxRetries; attempt += 1) {
            const ledger = await this.options.store.readLedger();
            const task = ledger.tasks[taskId];
            if (task === undefined)
                throw new Error(`Unknown task: ${taskId}`);
            try {
                const updated = await this.options.store.updateLedgerCas(ledger.version, (draft) => {
                    const target = draft.tasks[taskId];
                    if (target === undefined)
                        throw new Error(`Unknown task: ${taskId}`);
                    mutator(target);
                });
                const updatedTask = updated.tasks[taskId];
                if (updatedTask === undefined)
                    throw new Error(`Unknown task: ${taskId}`);
                return updatedTask;
            }
            catch (error) {
                if (error instanceof CasConflictError && attempt < maxRetries - 1)
                    continue;
                throw error;
            }
        }
        throw new Error(`Failed to update task ${taskId} after ${maxRetries} attempts`);
    }
    async spawnWorker(task, round, guidance) {
        if (task.worktreePath === undefined)
            throw new Error(`Task ${task.id} has no worktree`);
        const config = this.options.getConfig();
        const contextRaw = await this.options.store.readContextPredicates();
        const initialMessage = guidance === undefined || guidance.trim().length === 0
            ? `Begin task ${task.id}: ${task.title}. Follow the brief, commit clean checkpoints, then call ft_task_complete.`
            : `Resume task ${task.id}: ${task.title}. Human guidance:\n${guidance}\nFollow the brief, commit clean checkpoints, then call ft_task_complete.`;
        const spawned = await this.options.subagents.spawn({
            role: 'worker',
            taskId: task.id,
            round,
            ...(config.model === '' ? {} : { model: config.model }),
            cwd: task.worktreePath,
            systemPrompt: buildWorkerSystemPrompt({
                taskId: task.id,
                title: task.title,
                worktreePath: task.worktreePath,
                briefPath: task.briefPath,
                writeScopes: task.writeScopes,
                contextPredicates: contextRaw,
            }),
            initialMessage,
            freshContext: true,
        });
        this.workerSessions.set(spawned.sessionId, task.id);
        this.options.scopeRegistry.bind(spawned.sessionId, {
            role: 'worker',
            taskId: task.id,
            repoRoot: this.options.repoRoot,
            worktreePath: task.worktreePath,
            writeScopes: task.writeScopes,
        });
        await this.mutateTaskCas(task.id, (draft) => {
            draft.workerSessionId = spawned.sessionId;
            draft.updatedAt = this.now().toISOString();
        });
        this.options.watchdog.track(task.id, spawned.sessionId);
        await this.options.board.publish({
            from: `worker:${spawned.sessionId}`,
            to: 'coordinator',
            kind: 'STATUS',
            taskId: task.id,
            summary: `Worker ${spawned.sessionId} started round ${round} for ${task.id}`,
        });
    }
    async replaceWorkerFresh(task, round, verdict) {
        const config = this.options.getConfig();
        await this.detachWorker(task);
        if (task.worktreePath === undefined)
            throw new Error(`Task ${task.id} has no worktree`);
        const contextRaw = await this.options.store.readContextPredicates();
        const spawned = await this.options.subagents.spawn({
            role: 'worker',
            taskId: task.id,
            round,
            ...(config.model === '' ? {} : { model: config.model }),
            cwd: task.worktreePath,
            systemPrompt: buildWorkerSystemPrompt({
                taskId: task.id,
                title: task.title,
                worktreePath: task.worktreePath,
                briefPath: task.briefPath,
                writeScopes: task.writeScopes,
                contextPredicates: contextRaw,
            }),
            initialMessage: buildWorkerRetryMessage({
                taskId: task.id,
                round,
                maxRounds: config.maxReviewRounds,
                verdict,
                isFreshReplacement: true,
            }),
            freshContext: true,
        });
        this.workerSessions.set(spawned.sessionId, task.id);
        this.options.scopeRegistry.bind(spawned.sessionId, {
            role: 'worker',
            taskId: task.id,
            repoRoot: this.options.repoRoot,
            worktreePath: task.worktreePath,
            writeScopes: task.writeScopes,
        });
        await this.mutateTaskCas(task.id, (draft) => {
            draft.workerSessionId = spawned.sessionId;
            draft.updatedAt = this.now().toISOString();
        });
        this.options.watchdog.track(task.id, spawned.sessionId);
        await this.options.board.publish({
            from: `worker:${spawned.sessionId}`,
            to: 'coordinator',
            kind: 'STATUS',
            taskId: task.id,
            summary: `Fresh replacement worker ${spawned.sessionId} took over ${task.id} at round ${round}`,
        });
    }
    async detachWorker(task) {
        const sessionId = task.workerSessionId;
        if (sessionId === undefined)
            return;
        await this.options.subagents.interrupt(sessionId);
        this.options.scopeRegistry.unbind(sessionId);
        this.workerSessions.delete(sessionId);
        this.options.watchdog.untrack(task.id);
    }
    async advanceToVerification(taskId, receipt, receiptPath) {
        const current = await this.currentTask(taskId);
        if (current.status !== 'IN_PROGRESS' && current.status !== 'REVISING')
            return;
        this.options.watchdog.untrack(taskId);
        const task = await this.mutateTaskCas(taskId, (draft) => {
            draft.status = 'VERIFYING';
            draft.reviewRound = receipt.round;
            draft.lastReceiptPath = receiptPath;
            draft.updatedAt = this.now().toISOString();
        });
        let briefContent = `${task.title}\n\nAcceptance criteria:\n`
            + task.acceptanceCriteria.map((criterion) => `- ${criterion}`).join('\n');
        if (task.worktreePath === undefined || task.baseCommit === undefined) {
            throw new Error(`Task ${taskId} has no prepared worktree`);
        }
        const briefAbsolutePath = path.join(this.options.repoRoot, task.briefPath);
        try {
            briefContent = await fs.readFile(briefAbsolutePath, 'utf8');
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
        const diff = await this.options.worktrees.getTaskDiff(task.worktreePath, task.baseCommit);
        const config = this.options.getConfig();
        await this.verifierDispatcher.dispatch({
            task,
            receipt,
            receiptPath,
            diff,
            briefContent,
            verifierModel: config.verifierModel || config.model || undefined,
        });
        await this.updateStateMarkdown();
    }
    async escalateTask(taskId, reason) {
        const task = await this.currentTask(taskId);
        await this.detachWorker(task);
        await this.verifierDispatcher.cancel(taskId);
        const updated = await this.mutateTaskCas(taskId, (draft) => {
            draft.status = 'NEEDS_HUMAN';
            draft.updatedAt = this.now().toISOString();
        });
        await this.options.board.publish({
            from: 'host',
            to: 'coordinator',
            kind: 'ESCALATE',
            taskId,
            summary: `Task ${taskId} escalated: ${reason}`,
        });
        await this.updateStateMarkdown();
        await this.writeSolutionsIfSettled();
        return updated;
    }
    enqueueMerge(action) {
        const result = this.mergeQueue.then(action, action);
        this.mergeQueue = result.catch(() => undefined);
        return result;
    }
    async mergeVerifiedTask(task) {
        let current = await this.currentTask(task.id);
        current = await this.mutateTaskCas(task.id, (draft) => {
            draft.status = 'MERGING';
            draft.updatedAt = this.now().toISOString();
        });
        if (current.lastReceiptPath === undefined) {
            throw new Error(`Task ${task.id} has no gate receipt`);
        }
        const receipt = await this.options.store.readReceipt(current.lastReceiptPath);
        if (current.branch === undefined || current.worktreePath === undefined
            || current.baseCommit === undefined) {
            throw new Error(`Task ${task.id} is missing merge metadata`);
        }
        const config = this.options.getConfig();
        const postMergeVerifier = async (mergeDir) => {
            const detected = await detectVerifyCommand(mergeDir, config.verifyCommand, config.testCountRegex);
            const result = await (this.options.execCommand ?? defaultCommandExecutor)(detected.command, mergeDir);
            const testsRan = parseTestsRan(result.stdout, result.stderr, detected.testCountRegex);
            return {
                passed: result.exitCode === 0 && testsRan > 0,
                output: `${result.stdout}\n${result.stderr}`.trim(),
            };
        };
        const outcome = await this.options.merger.mergeTask({
            taskId: task.id,
            branch: current.branch,
            worktreePath: current.worktreePath,
            baseCommit: current.baseCommit,
            expectedWtreeHash: receipt.wtreeHash,
        }, postMergeVerifier);
        if (outcome.status === 'MERGED') {
            await this.detachWorker(current);
            await this.options.worktrees.removeWorktree(task.id, { deleteBranch: true });
            await this.mutateTaskCas(task.id, (draft) => {
                draft.status = 'DONE';
                draft.updatedAt = this.now().toISOString();
            });
            await this.options.board.publish({
                from: 'host',
                to: 'coordinator',
                kind: 'MERGED',
                taskId: task.id,
                summary: `Task ${task.id} merged into ${outcome.integrationBranch} as ${outcome.commitSha.slice(0, 12)}`,
                artifactPath: toPosixPath(current.lastReceiptPath),
            });
            await this.updateStateMarkdown();
            await this.scheduleWave();
            await this.writeSolutionsIfSettled();
            return;
        }
        const detail = outcome.status === 'ROLLBACK_TEST_FAILED'
            ? outcome.output
            : outcome.status === 'DRIFT_REJECTED'
                ? `${outcome.reason} (expected ${outcome.expectedHash}, actual ${outcome.actualHash})`
                : `Merge conflicts: ${outcome.conflictFiles.join(', ') || '(unknown)'}`;
        this.failureRecords.push({ taskId: task.id, kind: outcome.status, detail });
        await this.detachWorker(current);
        await this.mutateTaskCas(task.id, (draft) => {
            draft.status = 'NEEDS_HUMAN';
            draft.updatedAt = this.now().toISOString();
        });
        await this.options.board.publish({
            from: 'host',
            to: 'coordinator',
            kind: 'ESCALATE',
            taskId: task.id,
            summary: `Task ${task.id} could not be merged: ${outcome.status}`,
        });
        await this.updateStateMarkdown();
        await this.writeSolutionsIfSettled();
    }
    async pathExists(targetPath) {
        try {
            await fs.access(targetPath);
            return true;
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return false;
            throw error;
        }
    }
}
//# sourceMappingURL=orchestrator.js.map