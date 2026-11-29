import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { UserMessage } from '@deepseek-ai/dsh-session';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config.js';
import type { CommandExecutor } from '../src/gates/evidence-runner.js';
import { StallWatchdog } from '../src/gates/monitor.js';
import { ScopeRegistry } from '../src/gates/scope-guard.js';
import { SafeMerger } from '../src/git/merger.js';
import { runGit, WorktreeManager } from '../src/git/worktree.js';
import { BoardEventBus } from '../src/state/board.js';
import { StateStore } from '../src/state/store.js';
import type { FlashTeamConfig, GateReceipt, PlanTaskInput, VerifierVerdict } from '../src/types.js';
import { FlashTeamOrchestrator } from '../src/roles/orchestrator.js';
import type { SubagentAdapter, SubagentSpawnRequest } from '../src/roles/verifier.js';
import {
  validateVerifierVerdict,
  VerdictValidationError,
  VerifierDispatcher,
} from '../src/roles/verifier.js';
import { parseContextPredicates } from '../src/roles/prompts.js';

const tempDirectories: string[] = [];

class MockSubagents implements SubagentAdapter {
  readonly spawnRequests: SubagentSpawnRequest[] = [];
  readonly sentMessages: Array<{ sessionId: string; message: string }> = [];
  readonly interrupted: string[] = [];
  private sessionCounter = 0;

  async spawn(request: SubagentSpawnRequest): Promise<{ sessionId: string }> {
    this.spawnRequests.push(request);
    this.sessionCounter += 1;
    return { sessionId: `session-${this.sessionCounter}` };
  }

  async sendMessage(sessionId: string, message: string): Promise<void> {
    this.sentMessages.push({ sessionId, message });
  }

  async interrupt(sessionId: string): Promise<void> {
    this.interrupted.push(sessionId);
  }

  requestsFor(taskId: string, role?: SubagentSpawnRequest['role']): SubagentSpawnRequest[] {
    return this.spawnRequests.filter((request) =>
      request.taskId === taskId && (role === undefined || request.role === role));
  }
}

interface Harness {
  repoRoot: string;
  store: StateStore;
  board: BoardEventBus;
  worktrees: WorktreeManager;
  merger: SafeMerger;
  scopeRegistry: ScopeRegistry;
  watchdog: StallWatchdog;
  subagents: MockSubagents;
  orchestrator: FlashTeamOrchestrator;
  config: FlashTeamConfig;
  setExecutorResult(result: { exitCode: number; stdout: string; stderr: string }): void;
  executorCallCount(): number;
}

async function makeRepoRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flashteam-orchestrator-'));
  tempDirectories.push(root);
  await runGit(['init', '-q', '-b', 'main'], root);
  await runGit(['config', 'user.name', 'FlashTeam Test'], root);
  await runGit(['config', 'user.email', 'test@example.com'], root);
  await fs.writeFile(path.join(root, 'README.md'), 'initial\n');
  await runGit(['add', '.'], root);
  await runGit(['commit', '-qm', 'initial'], root);
  return root;
}

afterEach(async () => {
  while (tempDirectories.length > 0) {
    const directory = tempDirectories.pop()!;
    try {
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
});

function createHarness(repoRoot: string, overrides: Partial<FlashTeamConfig> = {}): Harness {
  const config: FlashTeamConfig = {
    ...DEFAULT_CONFIG,
    verifyCommand: 'fake test suite',
    testCountRegex: '(\\d+)\\s+passed',
    maxConcurrency: 3,
    maxReviewRounds: 3,
    ...overrides,
  };
  const store = new StateStore(repoRoot);
  const board = new BoardEventBus(store.boardPath);
  const worktrees = new WorktreeManager(repoRoot);
  const merger = new SafeMerger(repoRoot);
  const scopeRegistry = new ScopeRegistry();
  const watchdog = new StallWatchdog({ stallTimeoutMs: 60_000, board });
  const subagents = new MockSubagents();

  let executorResult = { exitCode: 0, stdout: '8 passed\n', stderr: '' };
  let calls = 0;
  const executor: CommandExecutor = async () => {
    calls += 1;
    return { ...executorResult, durationMs: 1 };
  };

  const orchestrator = new FlashTeamOrchestrator({
    repoRoot,
    store,
    board,
    worktrees,
    merger,
    scopeRegistry,
    watchdog,
    subagents,
    getConfig: () => config,
    execCommand: executor,
  });

  return {
    repoRoot,
    store,
    board,
    worktrees,
    merger,
    scopeRegistry,
    watchdog,
    subagents,
    orchestrator,
    config,
    setExecutorResult(result): void {
      executorResult = result;
    },
    executorCallCount(): number {
      return calls;
    },
  };
}

function planTask(taskId: string, area: string, dependsOn: string[] = []): PlanTaskInput {
  return {
    id: taskId,
    title: `Implement ${area}`,
    briefPath: `.flashteam/briefs/${taskId}.md`,
    dependsOn,
    writeScopes: [`src/${area}/**`],
    acceptanceCriteria: [`src/${area}/index.ts exports a deterministic value`],
  };
}

function makeReceipt(overrides: Partial<GateReceipt> = {}): GateReceipt {
  return {
    taskId: 'T-01',
    round: 1,
    wtreeHash: 'a'.repeat(64),
    verifyCommand: 'fake test suite',
    exitCode: 0,
    testsRan: 8,
    durationMs: 1,
    stdoutTail: 'RECEIPT_SENTINEL',
    stderrTail: '',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function verdictFor(
  decision: VerifierVerdict['decision'],
  receipt: GateReceipt,
  findings: VerifierVerdict['findings'] = [],
): VerifierVerdict {
  return {
    taskId: receipt.taskId,
    round: receipt.round,
    wtreeHash: receipt.wtreeHash,
    decision,
    findings,
  };
}

function reviseFinding(requiredFix: string, file: string): VerifierVerdict['findings'][number] {
  return {
    axis: 'spec',
    severity: 'blocker',
    file,
    line: 1,
    message: `Acceptance criterion missing: ${requiredFix}`,
    requiredFix,
  };
}

async function commitFile(worktreePath: string, relativePath: string, content: string): Promise<void> {
  const segments = relativePath.split('/');
  const absolutePath = path.join(worktreePath, ...segments);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content);
  await runGit(['add', relativePath], worktreePath);
  await runGit(['commit', '-qm', `update ${relativePath}`], worktreePath);
}

async function readIntegrationFile(repoRoot: string, relativePath: string): Promise<string> {
  const result = await runGit(['show', `flashteam/integration:${relativePath}`], repoRoot);
  return result.stdout;
}

function expectVerdictError(action: () => void, code: VerdictValidationError['code']): void {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  const isVerdictError = thrown instanceof Error
    && thrown.name === 'VerdictValidationError'
    && 'code' in thrown;
  if (!isVerdictError) {
    throw new Error(
      `Expected VerdictValidationError with code ${code}, got ${thrown instanceof Error ? thrown.message : String(thrown)}`,
    );
  }
  expect((thrown as VerdictValidationError).code).toBe(code);
}

describe('prompt builders and verifier dispatcher', () => {
  it('extracts clean CLASS.subkey=value predicates from CONTEXT.md', () => {
    const raw = [
      '# FlashTeam Context',
      '',
      'LOCK.lang = typescript ',
      'FEATURE.gateway.mode=strict',
      'INVALID lowercase.key=value',
      'lower.case=value',
      'CLASS.subkey = ',
      '# COMMENT.ignored=yes',
      'OPS.retries=3',
    ].join('\n');

    expect(parseContextPredicates(raw)).toEqual([
      'LOCK.lang=typescript',
      'FEATURE.gateway.mode=strict',
      'OPS.retries=3',
    ]);
  });

  it('registers pending verification before spawn and exposes only evidence', async () => {
    const repoRoot = await makeRepoRoot();
    const scopeRegistry = new ScopeRegistry();
    const receipt = makeReceipt({ taskId: 'T-SYNC' });
    let dispatcher: VerifierDispatcher | undefined;
    let observedPrompt = '';

    const adapter: SubagentAdapter = {
      async spawn(request) {
        observedPrompt = request.systemPrompt;
        expect(request.role).toBe('verifier');
        expect(request.freshContext).toBe(true);
        const verdict = verdictFor('PASS', receipt);
        expect(dispatcher?.submitVerdict(verdict, 'verifier-sync').decision).toBe('PASS');
        return { sessionId: 'verifier-sync' };
      },
      async sendMessage() {
        throw new Error('Verifier should not receive messages');
      },
      async interrupt() {
        return undefined;
      },
    };

    dispatcher = new VerifierDispatcher({ repoRoot, scopeRegistry, subagents: adapter });
    dispatcher.reserveSession('verifier-sync', 'T-SYNC');
    const result = await dispatcher.dispatch({
      task: { id: 'T-SYNC' },
      receipt,
      receiptPath: '.flashteam/receipts/T-SYNC-1.json',
      diff: 'DIFF_SENTINEL diff --git a/file b/file',
      briefContent: 'BRIEF_SENTINEL acceptance criteria',
      verifierModel: 'verifier-model',
    });

    expect(result.sessionId).toBe('verifier-sync');
    expect(result.bundle.briefContent).toContain('BRIEF_SENTINEL');
    expect(observedPrompt).toContain('BRIEF_SENTINEL');
    expect(observedPrompt).toContain('DIFF_SENTINEL');
    expect(observedPrompt).toContain('RECEIPT_SENTINEL');
    expect(observedPrompt).toContain('.flashteam/receipts/T-SYNC-1.json');
    expect(observedPrompt).not.toContain('CHAT_TRANSCRIPT_SENTINEL');
    expect(scopeRegistry.get('verifier-sync')).toBeUndefined();
  });

  it('rejects schema errors, mismatches, and failed receipts', async () => {
    const repoRoot = await makeRepoRoot();
    expectVerdictError(
      () => validateVerifierVerdict(
        { ...verdictFor('REVISE', makeReceipt({ taskId: 'T-SCHEMA' })), findings: [] },
        makeReceipt({ taskId: 'T-SCHEMA' }),
      ),
      'SCHEMA_INVALID',
    );

    expectVerdictError(
      () => validateVerifierVerdict(
        verdictFor('PASS', makeReceipt({ taskId: 'T-OTHER' })),
        makeReceipt({ taskId: 'T-TASK' }),
      ),
      'TASK_MISMATCH',
    );

    const directCases: Array<{ raw: unknown; receipt: GateReceipt; code: VerdictValidationError['code'] }> = [
      {
        raw: verdictFor('PASS', makeReceipt({ taskId: 'T-ROUND', round: 2 })),
        receipt: makeReceipt({ taskId: 'T-ROUND', round: 1 }),
        code: 'ROUND_MISMATCH',
      },
      {
        raw: verdictFor('PASS', makeReceipt({ taskId: 'T-HASH', wtreeHash: 'b'.repeat(64) })),
        receipt: makeReceipt({ taskId: 'T-HASH' }),
        code: 'HASH_MISMATCH',
      },
      {
        raw: verdictFor('PASS', makeReceipt({ taskId: 'T-RECEIPT', exitCode: 0, testsRan: 0 })),
        receipt: makeReceipt({ taskId: 'T-RECEIPT', exitCode: 0, testsRan: 0 }),
        code: 'RECEIPT_FAILED',
      },
    ];

    for (const testCase of directCases) {
      expectVerdictError(
        () => validateVerifierVerdict(testCase.raw, testCase.receipt),
        testCase.code,
      );
    }

    const dispatcherCases: Array<{ taskId: string; raw: unknown; receipt: GateReceipt; code: VerdictValidationError['code'] }> = [
      { taskId: 'T-SCHEMA', raw: { ...verdictFor('REVISE', makeReceipt({ taskId: 'T-SCHEMA' })), findings: [] }, receipt: makeReceipt({ taskId: 'T-SCHEMA' }), code: 'SCHEMA_INVALID' },
      { taskId: 'T-TASK', raw: verdictFor('PASS', makeReceipt({ taskId: 'T-OTHER' })), receipt: makeReceipt({ taskId: 'T-TASK' }), code: 'TASK_MISMATCH' },
      { taskId: 'T-ROUND', raw: verdictFor('PASS', makeReceipt({ taskId: 'T-ROUND', round: 2 })), receipt: makeReceipt({ taskId: 'T-ROUND', round: 1 }), code: 'ROUND_MISMATCH' },
      { taskId: 'T-HASH', raw: verdictFor('PASS', makeReceipt({ taskId: 'T-HASH', wtreeHash: 'b'.repeat(64) })), receipt: makeReceipt({ taskId: 'T-HASH' }), code: 'HASH_MISMATCH' },
      { taskId: 'T-RECEIPT', raw: verdictFor('PASS', makeReceipt({ taskId: 'T-RECEIPT', exitCode: 0, testsRan: 0 })), receipt: makeReceipt({ taskId: 'T-RECEIPT', exitCode: 0, testsRan: 0 }), code: 'RECEIPT_FAILED' },
    ];

    for (const testCase of dispatcherCases) {
      const dispatcher = new VerifierDispatcher({
        repoRoot,
        scopeRegistry: new ScopeRegistry(),
        subagents: new MockSubagents(),
      });
      const dispatched = await dispatcher.dispatch({
        task: { id: testCase.taskId },
        receipt: testCase.receipt,
        receiptPath: `.flashteam/receipts/${testCase.taskId}-1.json`,
        diff: 'diff',
        briefContent: 'brief',
      });
      expectVerdictError(() => dispatcher.submitVerdict(testCase.raw, dispatched.sessionId), testCase.code);
    }

    const emptyDispatcher = new VerifierDispatcher({
      repoRoot,
      scopeRegistry: new ScopeRegistry(),
      subagents: new MockSubagents(),
    });
    expectVerdictError(
      () => emptyDispatcher.submitVerdict(verdictFor('PASS', makeReceipt())),
      'NO_PENDING_VERIFICATION',
    );
  });
});

describe('FlashTeamOrchestrator E2E', () => {
  it('runs three parallel tasks through merge, retry, replacement, and escalation', async () => {
    const repoRoot = await makeRepoRoot();
    const harness = createHarness(repoRoot);
    const mainShaBefore = await harness.worktrees.getHeadCommit();

    await harness.orchestrator.startRun('Milestone 4 exit gate', 'milestone4-e2e');
    const tasks = [planTask('T-01', 'alpha'), planTask('T-02', 'beta'), planTask('T-03', 'gamma')];
    const briefs: Record<string, string> = {
      'T-01': 'BRIEF_T01_SENTINEL\nCreate src/alpha/index.ts.',
      'T-02': 'BRIEF_T02_SENTINEL\nCreate src/beta/index.ts.',
      'T-03': 'BRIEF_T03_SENTINEL\nCreate src/gamma/index.ts.',
    };
    const submitted = await harness.orchestrator.submitPlan(tasks, briefs);
    expect(submitted.topologicalOrder).toEqual(['T-01', 'T-02', 'T-03']);

    const afterPlan = await harness.store.readLedger();
    const workerRequests = harness.subagents.spawnRequests.filter((request) => request.role === 'worker');
    expect(workerRequests).toHaveLength(3);
    const worktreePaths = new Set(workerRequests.map((request) => request.cwd));
    expect(worktreePaths.size).toBe(3);

    for (const taskId of ['T-01', 'T-02', 'T-03']) {
      const sessionId = afterPlan.tasks[taskId]?.workerSessionId;
      expect(sessionId).toBeDefined();
      expect(harness.scopeRegistry.get(sessionId!)).toMatchObject({
        role: 'worker',
        taskId,
        repoRoot,
      });
      expect(harness.watchdog.isTracking(taskId)).toBe(true);
    }

    const requestByTask = new Map(workerRequests.map((request) => [request.taskId, request]));
    const sessionByTask = new Map(Object.values(afterPlan.tasks).map((task) => [task.id, task.workerSessionId!]));
    const alphaRequest = requestByTask.get('T-01')!;
    const betaRequest = requestByTask.get('T-02')!;
    const gammaRequest = requestByTask.get('T-03')!;

    await commitFile(alphaRequest.cwd, 'src/alpha/index.ts', 'export const alpha = 1;\n');
    const alphaGate = await harness.orchestrator.handleWorkerComplete('T-01', sessionByTask.get('T-01'));
    if (!alphaGate.passed) throw new Error('T-01 gate unexpectedly failed');

    const alphaVerifierRequest = harness.subagents.requestsFor('T-01', 'verifier')[0]!;
    expect(alphaVerifierRequest.systemPrompt).toContain('BRIEF_T01_SENTINEL');
    expect(alphaVerifierRequest.systemPrompt).toContain('=== DIFF ===');
    expect(alphaVerifierRequest.systemPrompt).toContain(alphaGate.receipt.wtreeHash);
    expect(alphaVerifierRequest.systemPrompt).not.toContain('CHAT_TRANSCRIPT_SENTINEL');

    await harness.orchestrator.handleVerdict(verdictFor('PASS', alphaGate.receipt));
    expect((await harness.store.readLedger()).tasks['T-01']?.status).toBe('DONE');
    expect(await readIntegrationFile(repoRoot, 'src/alpha/index.ts')).toContain('alpha = 1');

    await commitFile(betaRequest.cwd, 'src/beta/index.ts', 'export const beta = 1;\n');
    const betaGateOne = await harness.orchestrator.handleWorkerComplete('T-02', sessionByTask.get('T-02'));
    if (!betaGateOne.passed) throw new Error('T-02 round 1 gate unexpectedly failed');
    await harness.orchestrator.handleVerdict(verdictFor('REVISE', betaGateOne.receipt, [
      reviseFinding('T02 fix sentinel', 'src/beta/index.ts'),
    ]));

    expect(harness.subagents.requestsFor('T-02', 'worker')).toHaveLength(1);
    expect(harness.subagents.sentMessages.some((entry) =>
      entry.sessionId === sessionByTask.get('T-02') && entry.message.includes('T02 fix sentinel'))).toBe(true);

    await commitFile(betaRequest.cwd, 'src/beta/index.ts', 'export const beta = 2;\n');
    const betaGateTwo = await harness.orchestrator.handleWorkerComplete('T-02', sessionByTask.get('T-02'));
    if (!betaGateTwo.passed) throw new Error('T-02 round 2 gate unexpectedly failed');
    expect(betaGateTwo.receipt.round).toBe(2);
    await harness.orchestrator.handleVerdict(verdictFor('PASS', betaGateTwo.receipt));
    expect((await harness.store.readLedger()).tasks['T-02']?.status).toBe('DONE');
    expect(await readIntegrationFile(repoRoot, 'src/beta/index.ts')).toContain('beta = 2');

    await commitFile(gammaRequest.cwd, 'src/gamma/index.ts', 'export const gamma = 1;\n');
    const gammaGateOne = await harness.orchestrator.handleWorkerComplete('T-03', sessionByTask.get('T-03'));
    if (!gammaGateOne.passed) throw new Error('T-03 round 1 gate unexpectedly failed');
    await harness.orchestrator.handleVerdict(verdictFor('REVISE', gammaGateOne.receipt, [
      reviseFinding('T03 first fix sentinel', 'src/gamma/index.ts'),
    ]));
    expect(harness.subagents.sentMessages.some((entry) =>
      entry.sessionId === sessionByTask.get('T-03') && entry.message.includes('T03 first fix sentinel'))).toBe(true);

    await commitFile(gammaRequest.cwd, 'src/gamma/index.ts', 'export const gamma = 2;\n');
    const gammaGateTwo = await harness.orchestrator.handleWorkerComplete('T-03', sessionByTask.get('T-03'));
    if (!gammaGateTwo.passed) throw new Error('T-03 round 2 gate unexpectedly failed');
    await harness.orchestrator.handleVerdict(verdictFor('REVISE', gammaGateTwo.receipt, [
      reviseFinding('T03 second fix sentinel', 'src/gamma/index.ts'),
    ]));

    const gammaWorkerRequests = harness.subagents.requestsFor('T-03', 'worker');
    expect(gammaWorkerRequests).toHaveLength(2);
    const replacementRequest = gammaWorkerRequests[1]!;
    const oldGammaSession = sessionByTask.get('T-03')!;
    const replacementSession = (await harness.store.readLedger()).tasks['T-03']?.workerSessionId!;
    expect(replacementRequest.round).toBe(3);
    expect(replacementRequest.cwd).toBe(gammaRequest.cwd);
    expect(replacementRequest.initialMessage).toContain('Fresh replacement Worker');
    expect(replacementRequest.initialMessage).toContain('T03 second fix sentinel');
    expect(replacementSession).not.toBe(oldGammaSession);
    expect(harness.subagents.interrupted).toContain(oldGammaSession);
    expect(harness.scopeRegistry.get(oldGammaSession)).toBeUndefined();
    expect(harness.scopeRegistry.get(replacementSession)).toMatchObject({ role: 'worker', taskId: 'T-03' });
    expect(harness.watchdog.isTracking('T-03')).toBe(true);

    await commitFile(gammaRequest.cwd, 'src/gamma/fix.ts', 'export const fix = true;\n');
    const gammaGateThree = await harness.orchestrator.handleWorkerComplete('T-03', replacementSession);
    if (!gammaGateThree.passed) throw new Error('T-03 round 3 gate unexpectedly failed');
    expect(gammaGateThree.receipt.round).toBe(3);
    await harness.orchestrator.handleVerdict(verdictFor('REVISE', gammaGateThree.receipt, [
      reviseFinding('T03 final fix sentinel', 'src/gamma/fix.ts'),
    ]));

    const finalLedger = await harness.store.readLedger();
    expect(finalLedger.tasks['T-01']?.status).toBe('DONE');
    expect(finalLedger.tasks['T-02']?.status).toBe('DONE');
    expect(finalLedger.tasks['T-03']?.status).toBe('NEEDS_HUMAN');
    expect(await harness.worktrees.getCurrentBranch()).toBe('main');
    expect(await harness.worktrees.getHeadCommit()).toBe(mainShaBefore);
    await expect(fs.access(path.join(repoRoot, 'src', 'alpha', 'index.ts'))).rejects.toThrow();

    const stateMarkdown = await fs.readFile(path.join(repoRoot, '.flashteam', 'STATE.md'), 'utf8');
    expect(stateMarkdown).toContain('| T-01 |');
    expect(stateMarkdown).toContain('DONE');
    expect(stateMarkdown).toContain('| T-03 |');
    expect(stateMarkdown).toContain('NEEDS_HUMAN');

    const events = await harness.board.readTail(100);
    expect(events.some((event) => event.kind === 'MERGED' && event.taskId === 'T-01')).toBe(true);
    expect(events.some((event) => event.kind === 'MERGED' && event.taskId === 'T-02')).toBe(true);
    expect(events.some((event) => event.kind === 'ESCALATE' && event.taskId === 'T-03')).toBe(true);

    const solutionFiles = await fs.readdir(path.join(repoRoot, 'docs', 'solutions'));
    expect(solutionFiles.some((name) => /^\d{4}-\d{2}-\d{2}-.*\.md$/.test(name))).toBe(true);
    const solutionContent = await fs.readFile(
      path.join(repoRoot, 'docs', 'solutions', solutionFiles[0]!),
      'utf8',
    );
    expect(solutionContent).toContain('T02 fix sentinel');
    expect(solutionContent).toContain('T03 second fix sentinel');

    const summary = await harness.orchestrator.getStatusSummary();
    expect(summary.length).toBeLessThan(120);
    expect(summary).toContain('2/3 done · 0 verifying · 1 blocked');
  });

  it('unblocks downstream DAG tasks only after dependencies merge', async () => {
    const repoRoot = await makeRepoRoot();
    const harness = createHarness(repoRoot);
    await harness.orchestrator.startRun('DAG unblocking', 'dag-unblock');

    await harness.orchestrator.submitPlan(
      [planTask('T-01', 'alpha'), planTask('T-02', 'beta', ['T-01'])],
      {
        'T-01': 'BRIEF_T01\nCreate alpha.',
        'T-02': 'BRIEF_T02\nCreate beta.',
      },
    );

    const initialLedger = await harness.store.readLedger();
    expect(initialLedger.tasks['T-01']?.status).toBe('IN_PROGRESS');
    expect(initialLedger.tasks['T-02']?.status).toBe('PENDING');
    expect(harness.subagents.requestsFor('T-02', 'worker')).toHaveLength(0);

    const alphaRequest = harness.subagents.requestsFor('T-01', 'worker')[0]!;
    await commitFile(alphaRequest.cwd, 'src/alpha/index.ts', 'export const alpha = 1;\n');
    const gate = await harness.orchestrator.handleWorkerComplete(
      'T-01',
      initialLedger.tasks['T-01']?.workerSessionId,
    );
    if (!gate.passed) throw new Error('Gate unexpectedly failed');
    await harness.orchestrator.handleVerdict(verdictFor('PASS', gate.receipt));

    const afterMerge = await harness.store.readLedger();
    expect(afterMerge.tasks['T-01']?.status).toBe('DONE');
    expect(afterMerge.tasks['T-02']?.status).toBe('IN_PROGRESS');
    const betaRequests = harness.subagents.requestsFor('T-02', 'worker');
    expect(betaRequests).toHaveLength(1);
    expect(betaRequests[0]?.cwd).toContain(path.join('.flashteam', 'worktrees', 'T-02'));
  });

  it('resolves escalations with fresh workers and aborts the run cleanly', async () => {
    const repoRoot = await makeRepoRoot();
    const harness = createHarness(repoRoot);
    await harness.orchestrator.startRun('Escalation handling', 'escalation');
    await harness.orchestrator.submitPlan(
      [planTask('T-01', 'alpha'), planTask('T-02', 'beta')],
      { 'T-01': 'BRIEF_T01', 'T-02': 'BRIEF_T02' },
    );

    const before = await harness.store.readLedger();
    const oldSession = before.tasks['T-01']?.workerSessionId!;
    await harness.store.updateLedgerCas(before.version, (draft) => {
      draft.tasks['T-01']!.status = 'NEEDS_HUMAN';
    });

    const retried = await harness.orchestrator.resolveEscalation(
      'T-01',
      'retry_fresh',
      'Human guidance sentinel',
    );
    expect(retried.status).toBe('IN_PROGRESS');
    expect(retried.reviewRound).toBe(0);
    expect(retried.workerSessionId).not.toBe(oldSession);
    expect(harness.subagents.interrupted).toContain(oldSession);
    expect(harness.scopeRegistry.get(oldSession)).toBeUndefined();

    const retryRequest = harness.subagents.requestsFor('T-01', 'worker').at(-1)!;
    expect(retryRequest.round).toBe(1);
    expect(retryRequest.initialMessage).toContain('Human guidance sentinel');
    expect(harness.scopeRegistry.get(retried.workerSessionId!)).toMatchObject({
      role: 'worker',
      taskId: 'T-01',
    });

    await harness.orchestrator.abortRun();
    const afterAbort = await harness.store.readLedger();
    expect(Object.values(afterAbort.tasks).every((task) => task.status === 'ABORTED')).toBe(true);
    expect(harness.watchdog.isTracking('T-01')).toBe(false);
    expect(harness.watchdog.isTracking('T-02')).toBe(false);
    expect(await harness.scopeRegistry.list()).toHaveLength(0);

    const remainingWorktrees = await harness.worktrees.listWorktrees();
    expect(remainingWorktrees.some((worktree) =>
      worktree.path.includes(path.join('.flashteam', 'worktrees')))).toBe(false);
    await expect(fs.access(path.join(repoRoot, '.flashteam', 'STATE.md'))).resolves.toBeUndefined();
    await expect(fs.access(harness.store.boardPath)).resolves.toBeUndefined();
  });

  it('skips verifying tasks and escalates after turn-gate exhaustion', async () => {
    const repoRoot = await makeRepoRoot();
    const harness = createHarness(repoRoot);
    await harness.orchestrator.startRun('Turn gate', 'turn-gate');
    await harness.orchestrator.submitPlan([planTask('T-01', 'alpha')], { 'T-01': 'BRIEF_T01' });

    const ledger = await harness.store.readLedger();
    const sessionId = ledger.tasks['T-01']?.workerSessionId!;
    const request = harness.subagents.requestsFor('T-01', 'worker')[0]!;
    await commitFile(request.cwd, 'src/alpha/index.ts', 'export const alpha = 1;\n');

    await harness.store.updateLedgerCas(ledger.version, (draft) => {
      draft.tasks['T-01']!.status = 'VERIFYING';
    });

    const steeredMessages: UserMessage[] = [];
    const agent = {
      id: sessionId,
      steer(message: UserMessage): void {
        steeredMessages.push(message);
      },
    };
    const gate = harness.orchestrator.createTurnStoppingGate(1);
    const skipped = await gate.handleTurnStopping({ agent, turn: 1 });
    expect(skipped).toBeUndefined();
    expect(harness.executorCallCount()).toBe(0);

    const runningLedger = await harness.store.readLedger();
    await harness.store.updateLedgerCas(runningLedger.version, (draft) => {
      draft.tasks['T-01']!.status = 'IN_PROGRESS';
    });
    harness.setExecutorResult({ exitCode: 1, stdout: '0 passed\n', stderr: 'failure sentinel' });

    const firstFailure = await gate.handleTurnStopping({ agent, turn: 2 });
    expect(firstFailure?.passed).toBe(false);
    expect(steeredMessages).toHaveLength(1);
    expect(JSON.stringify(steeredMessages[0])).toContain('failure sentinel');

    const secondFailure = await gate.handleTurnStopping({ agent, turn: 3 });
    expect(secondFailure?.passed).toBe(false);
    expect((await harness.store.readLedger()).tasks['T-01']?.status).toBe('NEEDS_HUMAN');
    const events = await harness.board.readTail(20);
    expect(events.some((event) => event.kind === 'ESCALATE' && event.taskId === 'T-01')).toBe(true);
  });
});
