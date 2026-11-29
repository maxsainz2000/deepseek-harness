import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Config, resolveConfig } from '../src/config.js';
import { BoardBroadcastError, BoardEventBus } from '../src/state/board.js';
import { claimReadyTasks, getReadyTasks, validateDag, writeScopesOverlap } from '../src/state/dag.js';
import { CasConflictError, StateStore } from '../src/state/store.js';
import type { PlanTaskInput, TaskRecord, VerifierVerdict } from '../src/types.js';
import { VerifierVerdictSchema } from '../src/types.js';

const tempDirectories: string[] = [];

async function makeRepoRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flashteam-test-'));
  tempDirectories.push(root);
  return root;
}

afterEach(async () => {
  while (tempDirectories.length > 0) {
    const directory = tempDirectories.pop()!;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function planTask(
  id: string,
  dependsOn: string[] = [],
  writeScopes: string[] = [`src/${id}`],
): PlanTaskInput {
  return {
    id,
    title: `Task ${id}`,
    briefPath: `.flashteam/briefs/${id}.md`,
    dependsOn,
    writeScopes,
    acceptanceCriteria: ['Tests pass'],
  };
}

function taskRecord(id: string, status: TaskRecord['status'], writeScopes = [`src/${id}`]): TaskRecord {
  return {
    id,
    title: `Task ${id}`,
    briefPath: `.flashteam/briefs/${id}.md`,
    dependsOn: [],
    writeScopes,
    acceptanceCriteria: ['Tests pass'],
    status,
    reviewRound: 0,
    updatedAt: new Date().toISOString(),
  };
}

describe('DAG validation', () => {
  it('accepts a diamond graph and returns a deterministic topological order', () => {
    const result = validateDag([
      planTask('root'),
      planTask('left', ['root']),
      planTask('right', ['root']),
      planTask('join', ['left', 'right']),
    ]);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.topologicalOrder).toEqual(['root', 'left', 'right', 'join']);
      expect(result.topologicalOrder.indexOf('root')).toBeLessThan(result.topologicalOrder.indexOf('left'));
      expect(result.topologicalOrder.indexOf('root')).toBeLessThan(result.topologicalOrder.indexOf('right'));
      expect(result.topologicalOrder.indexOf('left')).toBeLessThan(result.topologicalOrder.indexOf('join'));
      expect(result.topologicalOrder.indexOf('right')).toBeLessThan(result.topologicalOrder.indexOf('join'));
    }
  });

  it('rejects a two-node cycle with both node ids', () => {
    const result = validateDag([
      planTask('a', ['b']),
      planTask('b', ['a']),
    ]);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.join(' ')).toMatch(/cycle/i);
      expect(result.errors.join(' ')).toContain('a');
      expect(result.errors.join(' ')).toContain('b');
    }
  });

  it('rejects a three-node cycle', () => {
    const result = validateDag([
      planTask('a', ['c']),
      planTask('b', ['a']),
      planTask('c', ['b']),
    ]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.errors.join(' ')).toMatch(/a -> b -> c -> a/);
  });

  it('rejects a self-dependency', () => {
    const result = validateDag([planTask('solo', ['solo'])]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.errors.join(' ')).toMatch(/cannot depend on itself/);
  });

  it('rejects an unknown dependency target', () => {
    const result = validateDag([planTask('child', ['missing'])]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.errors.join(' ')).toContain('missing');
  });

  it('rejects duplicate task ids', () => {
    const result = validateDag([planTask('same'), planTask('same', [], ['src/other'])]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.errors.join(' ')).toContain('Duplicate task id: same');
  });

  it('rejects an empty plan', () => {
    const result = validateDag([]);
    expect(result.valid).toBe(false);
  });

  it('rejects parallel tasks with identical or glob-vs-file overlapping scopes', () => {
    expect(writeScopesOverlap(['src/shared.ts'], ['src/shared.ts'])).toBe(true);
    expect(writeScopesOverlap(['src/*.ts'], ['src/a.ts'])).toBe(true);
    expect(writeScopesOverlap(['src/a*.ts'], ['src/*b.ts'])).toBe(true);

    const result = validateDag([
      planTask('first', [], ['src/*.ts']),
      planTask('second', [], ['src/a.ts']),
    ]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.errors.join(' ')).toContain('overlapping writeScopes');
  });

  it('rejects nested glob overlaps and Windows backslash paths', () => {
    expect(writeScopesOverlap(['src/auth/**'], ['src/auth/*.ts'])).toBe(true);
    expect(writeScopesOverlap(['src/**'], ['src/auth/*.ts'])).toBe(true);
    expect(writeScopesOverlap(['src\\auth\\**'], ['src/auth/login.ts'])).toBe(true);
    expect(writeScopesOverlap(['src\\*.ts'], ['src/a.ts'])).toBe(true);
  });

  it('allows serial dependent tasks with identical scopes', () => {
    const result = validateDag([
      planTask('first', [], ['src/shared.ts']),
      planTask('second', ['first'], ['src/shared.ts']),
    ]);
    expect(result.valid).toBe(true);
  });

  it('allows parallel tasks with disjoint globs', () => {
    expect(writeScopesOverlap(['src/*.ts'], ['src/*.md'])).toBe(false);
    expect(writeScopesOverlap(['src/a/**'], ['src/b/**'])).toBe(false);
    expect(writeScopesOverlap(['src/auth'], ['src/billing'])).toBe(false);
    const result = validateDag([
      planTask('first', [], ['src/*.ts']),
      planTask('second', [], ['src/*.md']),
      planTask('third', [], ['src/a/**']),
      planTask('fourth', [], ['src/b/**']),
    ]);
    expect(result.valid).toBe(true);
  });
});

describe('StateStore', () => {
  it('writes an initial ledger atomically and increments CAS versions', async () => {
    const store = new StateStore(await makeRepoRoot());
    await store.init();
    expect(await store.ledgerExists()).toBe(false);

    const initial = await store.initLedger('run-1');
    expect(initial.version).toBe(0);
    expect(await store.ledgerExists()).toBe(true);

    const updated = await store.updateLedgerCas(0, (ledger) => {
      ledger.tasks.alpha = taskRecord('alpha', 'PENDING');
    });
    expect(updated.version).toBe(1);
    expect(updated.tasks.alpha?.status).toBe('PENDING');
    expect((await store.readLedger()).version).toBe(1);
  });

  it('throws CasConflictError for a stale expected version', async () => {
    const store = new StateStore(await makeRepoRoot());
    await store.init();
    await store.initLedger('run-2');
    await store.updateLedgerCas(0, (ledger) => {
      ledger.runId = 'run-2-updated';
    });

    await expect(store.updateLedgerCas(0, () => undefined)).rejects.toBeInstanceOf(CasConflictError);
    await expect(store.updateLedgerCas(0, () => undefined)).rejects.toMatchObject({
      expectedVersion: 0,
      actualVersion: 1,
    });
  });

  it('serializes concurrent CAS updates within one process', async () => {
    const store = new StateStore(await makeRepoRoot());
    await store.init();
    await store.initLedger('run-concurrent');

    await expect(Promise.all([
      store.updateLedgerCas(0, (ledger) => {
        ledger.tasks.first = taskRecord('first', 'PENDING');
      }),
      store.updateLedgerCas(0, (ledger) => {
        ledger.tasks.second = taskRecord('second', 'PENDING');
      }),
    ])).rejects.toBeInstanceOf(CasConflictError);

    const ledger = await store.readLedger();
    expect(ledger.version).toBe(1);
    expect(Object.keys(ledger.tasks)).toEqual(['first']);
  });

  it('writes and reads receipts, rejecting paths outside the repo root', async () => {
    const store = new StateStore(await makeRepoRoot());
    await store.init();
    const receiptPath = await store.writeReceipt({
      taskId: 'alpha',
      round: 2,
      wtreeHash: 'abc123',
      verifyCommand: 'pnpm test',
      exitCode: 0,
      testsRan: 12,
      durationMs: 1500,
      stdoutTail: 'ok',
      stderrTail: '',
      createdAt: new Date().toISOString(),
    });
    expect(receiptPath).toBe('.flashteam/receipts/alpha-2.json');
    expect((await store.readReceipt(receiptPath)).testsRan).toBe(12);
    await expect(store.readReceipt('../outside.json')).rejects.toThrow(/escapes repository root/);
  });
});

describe('claimReadyTasks', () => {
  it('enforces maxConcurrency, dependency readiness, and scope non-overlap', async () => {
    const store = new StateStore(await makeRepoRoot());
    await store.init();
    const ledger = await store.initLedger('claim-run');
    ledger.tasks.root = taskRecord('root', 'DONE');
    ledger.tasks.first = { ...taskRecord('first', 'PENDING', ['src/a/**']), dependsOn: ['root'] };
    ledger.tasks.second = { ...taskRecord('second', 'READY', ['src/b/**']), dependsOn: ['root'] };
    ledger.tasks.third = { ...taskRecord('third', 'PENDING', ['src/a/shared.ts']), dependsOn: ['root'] };
    ledger.tasks.blocked = { ...taskRecord('blocked', 'PENDING', ['src/c/**']), dependsOn: ['first'] };
    await store.updateLedgerCas(0, (draft) => {
      draft.tasks = ledger.tasks;
    });

    expect(getReadyTasks(await store.readLedger()).map((task) => task.id))
      .toEqual(['first', 'second', 'third']);

    const claimed = await claimReadyTasks(store, 2);
    expect(claimed.map((task) => task.id)).toEqual(['first', 'second']);
    expect(claimed.every((task) => task.status === 'IN_PROGRESS')).toBe(true);

    const afterFirstClaim = await store.readLedger();
    expect(afterFirstClaim.version).toBe(2);
    expect(afterFirstClaim.tasks.first?.status).toBe('IN_PROGRESS');
    expect(afterFirstClaim.tasks.second?.status).toBe('IN_PROGRESS');
    expect(afterFirstClaim.tasks.third?.status).toBe('PENDING');

    expect(await claimReadyTasks(store, 2)).toEqual([]);
    expect(await claimReadyTasks(store, 4)).toEqual([]);

    await store.updateLedgerCas(2, (draft) => {
      draft.tasks.first!.status = 'DONE';
      draft.tasks.second!.status = 'DONE';
    });
    const secondBatch = await claimReadyTasks(store, 2);
    expect(secondBatch.map((task) => task.id)).toEqual(['blocked', 'third']);
  });
});

describe('BoardEventBus', () => {
  const boardInput = (summary: string) => ({
    from: 'coordinator' as const,
    to: 'worker:one' as const,
    kind: 'STATUS' as const,
    summary,
  });

  it('persists monotonic seq across reloads', async () => {
    const boardPath = path.join(await makeRepoRoot(), '.flashteam', 'board.jsonl');
    const first = new BoardEventBus(boardPath);
    const eventOne = await first.publish(boardInput('first'));
    const eventTwo = await first.publish(boardInput('second'));
    expect([eventOne.seq, eventTwo.seq]).toEqual([1, 2]);

    const reloaded = new BoardEventBus(boardPath);
    const eventThree = await reloaded.publish(boardInput('third'));
    expect(eventThree.seq).toBe(3);
    expect((await reloaded.readSince(1)).map((event) => event.seq)).toEqual([2, 3]);
    expect((await reloaded.readTail(2)).map((event) => event.seq)).toEqual([2, 3]);
  });

  it('rejects @all broadcasts and summaries over 400 characters', async () => {
    const bus = new BoardEventBus(path.join(await makeRepoRoot(), 'board.jsonl'));
    await expect(bus.publish({ ...boardInput('nope'), to: '@all' }))
      .rejects.toBeInstanceOf(BoardBroadcastError);
    await expect(bus.publish(boardInput('x'.repeat(401)))).rejects.toThrow();
  });

  it('resolves immediately for past events and wakes asynchronously on publish', async () => {
    const bus = new BoardEventBus(path.join(await makeRepoRoot(), 'board.jsonl'));
    const published = await bus.publish(boardInput('past'));
    expect(await bus.waitForEvent(0)).toEqual([published]);

    const pending = bus.waitForEvent(published.seq, {
      filter: (event) => event.summary === 'future',
    });
    let resolved = false;
    void pending.then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    const future = await bus.publish(boardInput('future'));
    expect(await pending).toEqual([future]);
  });

  it('resolves cleanly to an empty array on timeout and abort', async () => {
    const bus = new BoardEventBus(path.join(await makeRepoRoot(), 'board.jsonl'));
    await expect(bus.waitForEvent(0, { timeoutMs: 10 })).resolves.toEqual([]);

    const controller = new AbortController();
    const pending = bus.waitForEvent(0, { signal: controller.signal });
    controller.abort();
    await expect(pending).resolves.toEqual([]);
  });
});

describe('Config', () => {
  it('creates volatile schema wrappers and resolveConfig unwraps them', () => {
    const parsed = Config({ model: 'custom-model', verifierModel: '' });
    expect(typeof parsed.model.get).toBe('function');
    expect(parsed.model.get()).toBe('custom-model');

    const resolved = resolveConfig(parsed);
    expect(resolved.model).toBe('custom-model');
    expect(resolved.verifierModel).toBe('custom-model');
    expect(resolved.maxConcurrency).toBe(3);
  });

  it('applies defaults and accepts plain partial config values', () => {
    const resolved = resolveConfig({ maxReviewRounds: 99 });
    expect(resolved).toMatchObject({
      model: '',
      verifierModel: '',
      subagentProvider: 'spawn',
      maxConcurrency: 3,
      maxReviewRounds: 3,
      workerStallSec: 180,
      verifyCommand: '',
      testCountRegex: '(\\d+)\\s+passed',
      autoMerge: true,
    });
  });
});

describe('VerifierVerdictSchema', () => {
  it('rejects REVISE with empty findings and accepts PASS without findings', () => {
    const verdict: VerifierVerdict = {
      taskId: 'alpha',
      round: 1,
      wtreeHash: 'hash',
      decision: 'REVISE',
      findings: [],
    };
    expect(VerifierVerdictSchema.safeParse(verdict).success).toBe(false);
    expect(VerifierVerdictSchema.safeParse({ ...verdict, decision: 'PASS' }).success).toBe(true);
    expect(VerifierVerdictSchema.safeParse({
      ...verdict,
      findings: [{
        axis: 'tests',
        severity: 'blocker',
        file: 'src/a.ts',
        message: 'missing test',
        requiredFix: 'add test',
      }],
    }).success).toBe(true);
  });
});
