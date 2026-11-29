import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import type { UserMessage } from '@deepseek-ai/dsh-session';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandExecutor } from '../src/gates/evidence-runner.js';
import {
  detectVerifyCommand,
  parseTestsRan,
  runEvidenceGate,
  TurnStoppingGate,
  truncateTailLines,
  verifyReceiptFreshness,
} from '../src/gates/evidence-runner.js';
import { StallWatchdog } from '../src/gates/monitor.js';
import type { AgentRoleBinding } from '../src/gates/scope-guard.js';
import {
  evaluateScopeGuard,
  matchesWriteScopes,
  normalizeGuardPath,
  ScopeRegistry,
} from '../src/gates/scope-guard.js';
import { BoardEventBus } from '../src/state/board.js';
import { StateStore } from '../src/state/store.js';
import type { GateReceipt } from '../src/types.js';

const tempDirectories: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flashteam-gates-'));
  tempDirectories.push(root);
  return root;
}

afterEach(async () => {
  while (tempDirectories.length > 0) {
    const directory = tempDirectories.pop()!;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function coordinatorBinding(repoRoot: string): AgentRoleBinding {
  return { role: 'coordinator', repoRoot };
}

function workerBinding(worktreePath: string): AgentRoleBinding {
  return {
    role: 'worker',
    taskId: 'T-01',
    repoRoot: path.dirname(worktreePath),
    worktreePath,
    writeScopes: ['src/**', 'tests/**'],
  };
}

function verifierBinding(worktreePath: string): AgentRoleBinding {
  return {
    role: 'verifier',
    taskId: 'T-01',
    repoRoot: path.dirname(worktreePath),
    worktreePath,
  };
}

function toolExecution(sessionId: string, name: string, args: unknown): ToolExecution {
  return {
    callId: `call-${name}`,
    rootCallId: `call-${name}`,
    name,
    arguments: args,
    agent: { id: sessionId } as ToolExecution['agent'],
    signal: new AbortController().signal,
    token: Symbol('token') as ToolExecution['token'],
  };
}

function userMessage(text: string): UserMessage {
  return {
    id: `message-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function fakeExecutor(result: Partial<Awaited<ReturnType<CommandExecutor>>>): CommandExecutor {
  return async () => ({
    exitCode: 0,
    stdout: '12 passed\n',
    stderr: '',
    durationMs: 5,
    ...result,
  });
}

function makeReceipt(overrides: Partial<GateReceipt> = {}): GateReceipt {
  return {
    taskId: 'T-01',
    round: 1,
    wtreeHash: 'a'.repeat(64),
    verifyCommand: 'pnpm test',
    exitCode: 0,
    testsRan: 12,
    durationMs: 5,
    stdoutTail: '12 passed',
    stderrTail: '',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

async function initStore(root: string): Promise<StateStore> {
  const store = new StateStore(root);
  await store.init();
  return store;
}

describe('scope guard path helpers', () => {
  it('normalizes Windows paths and detects escapes', () => {
    const worktree = path.join(path.sep, 'repo', '.flashteam', 'worktrees', 'T-01');
    expect(normalizeGuardPath('src\\auth\\index.ts', worktree)).toEqual({
      relativePosixPath: 'src/auth/index.ts',
      escapesBase: false,
    });
    expect(normalizeGuardPath('../escape.ts', worktree).escapesBase).toBe(true);
    expect(
      normalizeGuardPath('C:\\repo\\.flashteam\\worktrees\\T-01\\src\\auth\\index.ts', 'C:\\repo\\.flashteam\\worktrees\\T-01'),
    ).toEqual({
      relativePosixPath: 'src/auth/index.ts',
      escapesBase: false,
    });
    expect(
      normalizeGuardPath('D:\\other\\file.ts', 'C:\\repo\\.flashteam\\worktrees\\T-01').escapesBase,
    ).toBe(true);
  });

  it('matches write scopes as normalized POSIX globs', () => {
    expect(matchesWriteScopes('src/auth/index.ts', ['src\\auth\\**'])).toBe(true);
    expect(matchesWriteScopes('docs/note.md', ['src/**'])).toBe(false);
  });
});

describe('evaluateScopeGuard', () => {
  it('blocks coordinator source writes and mutating shell commands', () => {
    const repoRoot = path.join(path.sep, 'repo');
    const binding = coordinatorBinding(repoRoot);
    expect(evaluateScopeGuard({
      toolName: 'write_file',
      args: { path: 'src/foo.ts' },
      binding,
    })).toMatchObject({ allowed: false, code: 'COORDINATOR_NO_WRITE' });
    expect(evaluateScopeGuard({
      toolName: 'bash',
      args: { command: 'git push origin main' },
      binding,
    })).toMatchObject({ allowed: false, code: 'COORDINATOR_NO_MUTATING_SHELL' });
    expect(evaluateScopeGuard({
      toolName: 'powershell',
      args: { command: 'Set-Content -Path foo.txt -Value x' },
      binding,
    })).toMatchObject({ allowed: false, code: 'COORDINATOR_NO_MUTATING_SHELL' });
  });

  it('allows coordinator brief and solution writes', () => {
    const repoRoot = path.join(path.sep, 'repo');
    for (const targetPath of [
      '.flashteam/briefs/T-01.md',
      'docs/solutions/2026-11-28-note.md',
    ]) {
      expect(evaluateScopeGuard({
        toolName: 'write_file',
        args: { path: targetPath },
        binding: coordinatorBinding(repoRoot),
      })).toEqual({ allowed: true });
    }
  });

  it('allows worker writes inside scopes including backslash paths', () => {
    const worktree = path.join(path.sep, 'repo', '.flashteam', 'worktrees', 'T-01');
    for (const targetPath of ['src/auth/index.ts', 'src\\auth\\index.ts', 'tests/unit.test.ts']) {
      expect(evaluateScopeGuard({
        toolName: 'write_file',
        args: { path: targetPath },
        binding: workerBinding(worktree),
      })).toEqual({ allowed: true });
    }
  });

  it('blocks worker writes outside scopes, escapes, and apply_patch violations', () => {
    const worktree = path.join(path.sep, 'repo', '.flashteam', 'worktrees', 'T-01');
    const binding = workerBinding(worktree);
    expect(evaluateScopeGuard({
      toolName: 'write_file',
      args: { path: 'docs/spec.md' },
      binding,
    })).toMatchObject({ allowed: false, code: 'SCOPE_VIOLATION' });
    expect(evaluateScopeGuard({
      toolName: 'write_file',
      args: { path: '../escape.ts' },
      binding,
    })).toMatchObject({ allowed: false, code: 'SCOPE_PATH_ESCAPE' });
    expect(evaluateScopeGuard({
      toolName: 'apply_patch',
      args: {
        patch: '*** Begin Patch\n*** Update File: docs/spec.md\n*** End Patch',
      },
      binding,
    })).toMatchObject({ allowed: false, code: 'SCOPE_VIOLATION' });
    expect(evaluateScopeGuard({
      toolName: 'write_file',
      args: {},
      binding,
    })).toMatchObject({ allowed: false, code: 'SCOPE_PATH_MISSING' });
  });

  it('blocks worker subagents and forbidden git commands', () => {
    const worktree = path.join(path.sep, 'repo', '.flashteam', 'worktrees', 'T-01');
    const binding = workerBinding(worktree);
    for (const toolName of ['spawn_agent', 'delegate_task', 'custom_subagent_tool']) {
      expect(evaluateScopeGuard({ toolName, args: {}, binding }))
        .toMatchObject({ allowed: false, code: 'WORKER_NO_SUBAGENTS' });
    }
    for (const command of [
      'git checkout main',
      'git push',
      'git worktree remove ../T-01',
    ]) {
      expect(evaluateScopeGuard({
        toolName: 'bash',
        args: { command },
        binding,
      })).toMatchObject({ allowed: false, code: 'WORKER_FORBIDDEN_GIT' });
    }
    expect(evaluateScopeGuard({
      toolName: 'bash',
      args: { command: 'git status --short' },
      binding,
    })).toEqual({ allowed: true });
  });

  it('keeps verifiers read-only without subagents', () => {
    const worktree = path.join(path.sep, 'repo', '.flashteam', 'worktrees', 'T-01');
    const binding = verifierBinding(worktree);
    expect(evaluateScopeGuard({
      toolName: 'edit_file',
      args: { path: 'src/auth/index.ts' },
      binding,
    })).toMatchObject({ allowed: false, code: 'VERIFIER_READ_ONLY' });
    expect(evaluateScopeGuard({
      toolName: 'spawn_agent',
      args: {},
      binding,
    })).toMatchObject({ allowed: false, code: 'VERIFIER_NO_SUBAGENTS' });
    expect(evaluateScopeGuard({
      toolName: 'bash',
      args: { command: 'echo hi > file.txt' },
      binding,
    })).toMatchObject({ allowed: false, code: 'VERIFIER_NO_MUTATING_SHELL' });
  });
});

describe('ScopeRegistry', () => {
  it('registers bindings and denies through the tool guard', () => {
    const registry = new ScopeRegistry();
    const worktree = path.join(path.sep, 'repo', '.flashteam', 'worktrees', 'T-01');
    registry.bind('worker:T-01', workerBinding(worktree));
    expect(registry.get('worker:T-01')?.role).toBe('worker');
    expect(registry.list()).toHaveLength(1);

    const guard = registry.createToolGuard();
    const denial = guard(toolExecution('worker:T-01', 'write_file', { path: 'docs/spec.md' }));
    expect(denial).toMatchObject({
      reason: expect.stringContaining('outside allowed write scopes'),
      info: { name: 'ScopeGuardError', code: 'SCOPE_VIOLATION' },
    });
    expect(guard(toolExecution('unbound', 'write_file', { path: 'docs/spec.md' }))).toBeUndefined();
    expect(guard(toolExecution('worker:T-01', 'read_file', { path: 'docs/spec.md' }))).toBeUndefined();

    registry.unbind('worker:T-01');
    expect(registry.get('worker:T-01')).toBeUndefined();
    expect(registry.list()).toHaveLength(0);
  });
});

describe('detectVerifyCommand', () => {
  it('detects dotnet projects', async () => {
    const root = await makeRoot();
    await fs.writeFile(path.join(root, 'Solution.csproj'), '<Project />');
    expect(await detectVerifyCommand(root, '', '')).toEqual({
      command: 'dotnet test --nologo',
      testCountRegex: 'Passed:\\s*(\\d+)',
      source: 'dotnet',
    });
  });

  it('detects pnpm scripts and pytest manifests', async () => {
    const nodeRoot = await makeRoot();
    await fs.writeFile(path.join(nodeRoot, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    expect(await detectVerifyCommand(nodeRoot, '', '')).toMatchObject({ command: 'pnpm test', source: 'pnpm' });

    const pythonRoot = await makeRoot();
    await fs.writeFile(path.join(pythonRoot, 'pyproject.toml'), '[tool.pytest]');
    expect(await detectVerifyCommand(pythonRoot, '', '')).toMatchObject({ command: 'pytest -q', source: 'pytest' });
  });

  it('prefers an explicit override', async () => {
    const root = await makeRoot();
    await fs.writeFile(path.join(root, 'Solution.csproj'), '<Project />');
    expect(await detectVerifyCommand(root, '  npm run verify  ', '(\\d+) tests')).toEqual({
      command: 'npm run verify',
      testCountRegex: '(\\d+) tests',
      source: 'configured',
    });
  });
});

describe('evidence parsing helpers', () => {
  it('truncates stdout and stderr tails to the last 120 lines', () => {
    const output = Array.from({ length: 130 }, (_, index) => `line-${index}`).join('\n');
    const tail = truncateTailLines(output);
    expect(tail.split('\n')).toHaveLength(120);
    expect(tail).toContain('line-129');
    expect(tail).not.toContain('line-9\n');
  });

  it('sums matching test counts and ignores invalid patterns', () => {
    expect(parseTestsRan('3 passed\n', '2 passed', '(\\d+)\\s+passed')).toBe(5);
    expect(parseTestsRan('0 passed', '', '(\\d+)\\s+passed')).toBe(0);
    expect(parseTestsRan('3 passed', '', '([\\d+]')).toBe(0);
  });
});

describe('runEvidenceGate', () => {
  it('writes a validated receipt and passes with tests', async () => {
    const root = await makeRoot();
    const store = await initStore(root);
    const result = await runEvidenceGate({
      taskId: 'T-01',
      round: 1,
      worktreePath: root,
      baseCommit: 'a'.repeat(40),
      config: { verifyCommand: 'pnpm test', testCountRegex: '(\\d+)\\s+passed' },
      store,
      computeWtreeHash: async () => 'b'.repeat(64),
      execCommand: fakeExecutor({ stdout: '12 passed' }),
    });
    expect(result.passed).toBe(true);
    expect(result.receipt.testsRan).toBe(12);
    expect(await store.readReceipt(result.receiptPath)).toEqual(result.receipt);
  });

  it('returns NON_ZERO_EXIT with a 120-line tail', async () => {
    const root = await makeRoot();
    const store = await initStore(root);
    const longOutput = Array.from({ length: 130 }, (_, index) => `stdout-${index}`).join('\n');
    const result = await runEvidenceGate({
      taskId: 'T-01',
      round: 1,
      worktreePath: root,
      baseCommit: 'a'.repeat(40),
      config: { verifyCommand: 'pnpm test', testCountRegex: '' },
      store,
      computeWtreeHash: async () => 'b'.repeat(64),
      execCommand: fakeExecutor({ exitCode: 2, stdout: longOutput, stderr: 'fatal error' }),
    });
    expect(result).toMatchObject({ passed: false, failureKind: 'NON_ZERO_EXIT' });
    if (result.passed) throw new Error('expected failure');
    expect(result.receipt.stdoutTail.split('\n')).toHaveLength(120);
    expect(result.feedback).toContain('code 2');
    expect(result.feedback).toContain('fatal error');
  });

  it('returns ZERO_RUN when no tests are reported', async () => {
    const root = await makeRoot();
    const store = await initStore(root);
    const result = await runEvidenceGate({
      taskId: 'T-01',
      round: 1,
      worktreePath: root,
      baseCommit: 'a'.repeat(40),
      config: { verifyCommand: 'pnpm test', testCountRegex: '' },
      store,
      computeWtreeHash: async () => 'b'.repeat(64),
      execCommand: fakeExecutor({ stdout: 'no tests found' }),
    });
    expect(result).toMatchObject({ passed: false, failureKind: 'ZERO_RUN' });
    if (result.passed) throw new Error('expected failure');
    expect(result.feedback).toContain('ZERO-RUN violation');
    expect(result.receipt.testsRan).toBe(0);
  });

  it('detects receipt hash drift', async () => {
    const root = await makeRoot();
    const receipt = makeReceipt();
    expect(await verifyReceiptFreshness(receipt, root, 'a'.repeat(40), async () => 'a'.repeat(64)))
      .toEqual({ valid: true, actualHash: 'a'.repeat(64) });
    expect(await verifyReceiptFreshness(receipt, root, 'a'.repeat(40), async () => 'c'.repeat(64)))
      .toEqual({ valid: false, actualHash: 'c'.repeat(64) });
  });
});

describe('TurnStoppingGate', () => {
  function makeAgent(): { agent: { id: string; steer: ReturnType<typeof vi.fn> }; steered: UserMessage[] } {
    const steered: UserMessage[] = [];
    return {
      agent: {
        id: 'worker:T-01',
        steer: vi.fn((message: UserMessage) => { steered.push(message); }),
      },
      steered,
    };
  }

  it('steers on failures, exhausts after the cap, and resets on pass', async () => {
    const root = await makeRoot();
    const store = await initStore(root);
    const board = new BoardEventBus(path.join(root, '.flashteam', 'board.jsonl'));
    const onGateExhausted = vi.fn();
    const onGatePassed = vi.fn();
    const gate = new TurnStoppingGate({
      store,
      board,
      resolveWorkerTask: async () => ({
        taskId: 'T-01',
        round: 1,
        worktreePath: root,
        baseCommit: 'a'.repeat(40),
      }),
      getConfig: () => ({ verifyCommand: 'pnpm test', testCountRegex: '(\\d+)\\s+passed' }),
      computeWtreeHash: async () => 'b'.repeat(64),
      execCommand: fakeExecutor({
        exitCode: 1,
        stdout: '',
        stderr: 'failure',
      }),
      maxLocalFixAttempts: 2,
      onGateExhausted,
      onGatePassed,
    });

    const first = makeAgent();
    await gate.handleTurnStopping({ agent: first.agent, turn: 1 });
    expect(first.steered).toHaveLength(1);
    expect(gate.getAttempts('T-01')).toBe(1);

    const second = makeAgent();
    await gate.handleTurnStopping({ agent: second.agent, turn: 2 });
    expect(second.steered).toHaveLength(1);

    const thirdFailure = makeAgent();
    await gate.handleTurnStopping({ agent: thirdFailure.agent, turn: 3 });
    expect(thirdFailure.steered).toHaveLength(0);
    expect(onGateExhausted).toHaveBeenCalledTimes(1);
    expect((await board.readTail()).filter((event) => event.kind === 'GATE_FAIL')).toHaveLength(3);

    const gatePassed = new TurnStoppingGate({
      store,
      board,
      resolveWorkerTask: async () => ({
        taskId: 'T-01',
        round: 1,
        worktreePath: root,
        baseCommit: 'a'.repeat(40),
      }),
      getConfig: () => ({ verifyCommand: 'pnpm test', testCountRegex: '(\\d+)\\s+passed' }),
      computeWtreeHash: async () => 'b'.repeat(64),
      execCommand: fakeExecutor({ stdout: '7 passed' }),
      onGatePassed,
    });
    const passingAgent = makeAgent();
    const passed = await gatePassed.handleTurnStopping({ agent: passingAgent.agent, turn: 4 });
    expect(passed?.passed).toBe(true);
    expect(onGatePassed).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'T-01' }));
    expect(passingAgent.steered).toHaveLength(0);

    gate.resetAttempts('T-01');
    expect(gate.getAttempts('T-01')).toBe(0);
  });
});

describe('StallWatchdog', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits STALL after the timeout and notifies onStall', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const root = await makeRoot();
    const board = new BoardEventBus(path.join(root, '.flashteam', 'board.jsonl'));
    const onStall = vi.fn();
    let currentTime = 1_000;
    const watchdog = new StallWatchdog({
      stallTimeoutMs: 180_000,
      board,
      onStall,
      now: () => currentTime,
    });
    watchdog.track('T-01', 'worker:T-01');
    expect(watchdog.isTracking('T-01')).toBe(true);
    currentTime += 180_000;
    await vi.advanceTimersByTimeAsync(180_000);
    await vi.waitFor(async () => {
      const events = (await board.readTail()).filter((event) => event.kind === 'STALL');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        from: 'host',
        to: 'coordinator',
        taskId: 'T-01',
      });
    });
    expect(onStall).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'T-01' }));
    expect(watchdog.isTracking('T-01')).toBe(false);
  });

  it('heartbeat, untrack, and stopAll cancel pending timers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const root = await makeRoot();
    const board = new BoardEventBus(path.join(root, '.flashteam', 'board.jsonl'));
    const onStall = vi.fn();
    const watchdog = new StallWatchdog({ stallTimeoutMs: 1_000, board, onStall });

    watchdog.track('T-01', 'worker:T-01');
    await vi.advanceTimersByTimeAsync(600);
    watchdog.heartbeat('T-01');
    await vi.advanceTimersByTimeAsync(600);
    expect((await board.readTail()).filter((event) => event.kind === 'STALL')).toHaveLength(0);
    expect(watchdog.isTracking('T-01')).toBe(true);

    watchdog.untrack('T-01');
    expect(watchdog.isTracking('T-01')).toBe(false);
    watchdog.track('T-02', 'worker:T-02');
    watchdog.stopAll();
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await board.readTail()).filter((event) => event.kind === 'STALL')).toHaveLength(0);
    expect(watchdog.isTracking('T-02')).toBe(false);
  });
});
