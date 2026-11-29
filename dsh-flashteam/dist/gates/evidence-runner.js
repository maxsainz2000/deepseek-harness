import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { GateReceiptSchema } from '../types.js';
const DEFAULT_TEST_COUNT_REGEX = '(\\d+)\\s+passed';
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export async function detectVerifyCommand(worktreePath, configuredCommand, configuredRegex) {
    const command = configuredCommand.trim();
    if (command.length > 0) {
        return {
            command,
            testCountRegex: configuredRegex || DEFAULT_TEST_COUNT_REGEX,
            source: 'configured',
        };
    }
    let entries;
    try {
        entries = await fs.readdir(worktreePath);
    }
    catch {
        entries = [];
    }
    if (entries.some((entry) => /\.(?:sln|csproj|vbproj)$/i.test(entry))) {
        return { command: 'dotnet test --nologo', testCountRegex: 'Passed:\\s*(\\d+)', source: 'dotnet' };
    }
    if (entries.includes('package.json')) {
        try {
            const parsed = JSON.parse(await fs.readFile(path.join(worktreePath, 'package.json'), 'utf8'));
            if (isRecord(parsed) && isRecord(parsed.scripts)
                && typeof parsed.scripts.test === 'string'
                && parsed.scripts.test.trim().length > 0) {
                return {
                    command: 'pnpm test',
                    testCountRegex: DEFAULT_TEST_COUNT_REGEX,
                    source: 'pnpm',
                };
            }
        }
        catch {
            entries = entries.filter((entry) => entry !== 'package.json');
        }
    }
    if (entries.some((entry) => /^pyproject\.toml$/i.test(entry) || /^pytest\.ini$/i.test(entry))) {
        return { command: 'pytest -q', testCountRegex: DEFAULT_TEST_COUNT_REGEX, source: 'pytest' };
    }
    return {
        command: 'pnpm test',
        testCountRegex: configuredRegex || DEFAULT_TEST_COUNT_REGEX,
        source: 'fallback',
    };
}
export function truncateTailLines(output, maxLines = 120) {
    const lines = output.split(/\r?\n/);
    return lines.slice(-maxLines).join('\n');
}
export function parseTestsRan(stdout, stderr, testCountRegex) {
    let regex;
    try {
        regex = new RegExp(testCountRegex, 'gi');
    }
    catch {
        return 0;
    }
    let total = 0;
    for (const match of `${stdout}\n${stderr}`.matchAll(regex)) {
        const count = Number.parseInt(match[1] ?? '', 10);
        if (Number.isInteger(count) && count > 0)
            total += count;
    }
    return total;
}
export async function defaultCommandExecutor(command, cwd, signal) {
    const startedAt = Date.now();
    const isWindows = process.platform === 'win32';
    const child = spawn(isWindows ? 'cmd.exe' : 'sh', isWindows ? ['/d', '/s', '/c', command] : ['-c', command], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exitCode = await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => resolve(code ?? 1));
    });
    return { exitCode, stdout, stderr, durationMs: Date.now() - startedAt };
}
export async function runEvidenceGate(input) {
    const detected = await detectVerifyCommand(input.worktreePath, input.config.verifyCommand, input.config.testCountRegex);
    const executor = input.execCommand ?? defaultCommandExecutor;
    const execution = await executor(detected.command, input.worktreePath, input.signal);
    const stdoutTail = truncateTailLines(execution.stdout);
    const stderrTail = truncateTailLines(execution.stderr);
    const testsRan = parseTestsRan(execution.stdout, execution.stderr, detected.testCountRegex);
    const wtreeHash = await input.computeWtreeHash(input.worktreePath, input.baseCommit);
    const candidate = {
        taskId: input.taskId,
        round: input.round,
        wtreeHash,
        verifyCommand: detected.command,
        exitCode: execution.exitCode,
        testsRan,
        durationMs: execution.durationMs,
        stdoutTail,
        stderrTail,
        createdAt: new Date().toISOString(),
    };
    const receipt = GateReceiptSchema.parse(candidate);
    const receiptPath = await input.store.writeReceipt(receipt);
    if (execution.exitCode !== 0) {
        const feedback = [
            `Evidence gate failed: command exited with code ${execution.exitCode}.`,
            `Command: ${detected.command}`,
            `testsRan: ${testsRan}; wtreeHash: ${wtreeHash}`,
            `stderr tail:\n${stderrTail || '(empty)'}`,
            `stdout tail:\n${stdoutTail || '(empty)'}`,
            'Fix the failure in your worktree and rerun verification.',
        ].join('\n');
        return { passed: false, failureKind: 'NON_ZERO_EXIT', receipt, receiptPath, feedback };
    }
    if (testsRan === 0) {
        const feedback = [
            'ZERO-RUN violation: verification exited successfully but 0 tests ran.',
            `Command: ${detected.command}`,
            `Regex: ${detected.testCountRegex}`,
            `wtreeHash: ${wtreeHash}`,
            `stdout tail:\n${stdoutTail || '(empty)'}`,
            `stderr tail:\n${stderrTail || '(empty)'}`,
            'Ensure real tests execute and report a nonzero passing count, then rerun verification.',
        ].join('\n');
        return { passed: false, failureKind: 'ZERO_RUN', receipt, receiptPath, feedback };
    }
    return { passed: true, receipt, receiptPath };
}
export async function verifyReceiptFreshness(receipt, worktreePath, baseCommit, computeWtreeHash) {
    const actualHash = await computeWtreeHash(worktreePath, baseCommit);
    return { valid: actualHash === receipt.wtreeHash, actualHash };
}
export class TurnStoppingGate {
    options;
    attempts = new Map();
    maxLocalFixAttempts;
    constructor(options) {
        this.options = options;
        this.maxLocalFixAttempts = options.maxLocalFixAttempts ?? 3;
    }
    async handleTurnStopping(payload) {
        const task = await this.options.resolveWorkerTask(payload.agent.id);
        if (task === undefined)
            return undefined;
        const result = await runEvidenceGate({
            taskId: task.taskId,
            round: task.round,
            worktreePath: task.worktreePath,
            baseCommit: task.baseCommit,
            config: this.options.getConfig(),
            store: this.options.store,
            computeWtreeHash: this.options.computeWtreeHash,
            execCommand: this.options.execCommand,
            signal: payload.signal,
        });
        if (result.passed) {
            this.attempts.delete(task.taskId);
            await this.options.onGatePassed?.({
                taskId: task.taskId,
                sessionId: payload.agent.id,
                receipt: result.receipt,
                receiptPath: result.receiptPath,
            });
            return result;
        }
        const attempts = (this.attempts.get(task.taskId) ?? 0) + 1;
        this.attempts.set(task.taskId, attempts);
        await this.options.board.publish({
            from: 'host',
            to: 'coordinator',
            kind: 'GATE_FAIL',
            taskId: task.taskId,
            summary: result.feedback.slice(0, 400),
            artifactPath: result.receiptPath,
        });
        if (attempts <= this.maxLocalFixAttempts) {
            payload.agent.steer(createUserMessage({
                content: [{ type: 'text', text: `FlashTeam evidence gate failed (attempt ${attempts}/${this.maxLocalFixAttempts}).\n${result.feedback}` }],
                source: { kind: 'user' },
            }));
        }
        else {
            await this.options.onGateExhausted?.({
                taskId: task.taskId,
                sessionId: payload.agent.id,
                result,
            });
        }
        return result;
    }
    resetAttempts(taskId) {
        this.attempts.delete(taskId);
    }
    getAttempts(taskId) {
        return this.attempts.get(taskId) ?? 0;
    }
}
//# sourceMappingURL=evidence-runner.js.map