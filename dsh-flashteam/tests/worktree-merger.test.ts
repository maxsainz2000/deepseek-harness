import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeWtreeHash } from '../src/git/fingerprint.js';
import { SafeMerger } from '../src/git/merger.js';
import type { MergeTaskRequest } from '../src/git/merger.js';
import { runGit, withWindowsRetry, WorktreeManager } from '../src/git/worktree.js';

const tempDirectories: string[] = [];

async function makeRepoRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flashteam-merge-test-'));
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

async function commitFile(worktreePath: string, fileName: string, content: string): Promise<void> {
  await fs.writeFile(path.join(worktreePath, fileName), content);
  await runGit(['add', fileName], worktreePath);
  await runGit(['commit', '-qm', `update ${fileName}`], worktreePath);
}

async function readIntegrationFile(repoRoot: string, fileName: string): Promise<string> {
  const result = await runGit(
    ['show', `flashteam/integration:${fileName}`],
    repoRoot,
  );
  return result.stdout;
}

async function taskRequest(
  repoRoot: string,
  taskId: string,
): Promise<MergeTaskRequest> {
  const manager = new WorktreeManager(repoRoot);
  const branch = manager.branchFor(taskId);
  const worktreePath = manager.worktreePathFor(taskId);
  const result = await runGit(['merge-base', 'flashteam/integration', branch], repoRoot);
  const baseCommit = result.stdout.trim();
  return {
    taskId,
    branch,
    worktreePath,
    baseCommit,
    expectedWtreeHash: await computeWtreeHash(worktreePath, baseCommit),
  };
}

describe('WorktreeManager', () => {
  it('creates an isolated task worktree, lists it, and removes it', async () => {
    const repoRoot = await makeRepoRoot();
    const manager = new WorktreeManager(repoRoot);
    const created = await manager.createWorktree('T-01');

    expect(created.taskId).toBe('T-01');
    expect(created.branch).toBe('flashteam/T-01');
    expect(created.baseCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(created.worktreePath).toBe(path.join(repoRoot, '.flashteam', 'worktrees', 'T-01'));
    expect(await manager.getHeadCommit()).toBe(created.baseCommit);
    expect(await manager.getCurrentBranch()).toBe('main');
    expect(await manager.getCurrentBranch(created.worktreePath)).toBe(created.branch);

    await commitFile(created.worktreePath, 'task.txt', 'task only\n');
    await expect(fs.access(path.join(repoRoot, 'task.txt'))).rejects.toThrow();

    const worktrees = await manager.listWorktrees();
    expect(worktrees).toHaveLength(2);
    expect(worktrees.some((worktree) => (
      path.resolve(worktree.path) === path.resolve(repoRoot) && worktree.branch === 'main'
    ))).toBe(true);
    expect(worktrees.some((worktree) => (
      path.resolve(worktree.path) === path.resolve(created.worktreePath) && worktree.branch === created.branch
    ))).toBe(true);

    await manager.removeWorktree('T-01', { deleteBranch: true });
    expect(await manager.branchExists(created.branch)).toBe(false);
    expect((await manager.listWorktrees()).some((worktree) => (
      path.resolve(worktree.path) === path.resolve(created.worktreePath)
    ))).toBe(false);
    await expect(fs.access(created.worktreePath)).rejects.toThrow();
  });

  it('rejects unsafe task ids in generated paths and branches', async () => {
    const repoRoot = await makeRepoRoot();
    const manager = new WorktreeManager(repoRoot);
    expect(() => manager.worktreePathFor('../escape')).toThrow(/Unsafe task id/);
    expect(() => manager.branchFor('bad id')).toThrow(/Unsafe task id/);
  });

  it('prunes all FlashTeam worktrees', async () => {
    const repoRoot = await makeRepoRoot();
    const manager = new WorktreeManager(repoRoot);
    const created = await manager.createWorktree('T-PRUNE');
    expect((await manager.listWorktrees()).some((worktree) => (
      path.resolve(worktree.path) === path.resolve(created.worktreePath)
    ))).toBe(true);

    await manager.pruneAllFlashTeamWorktrees({ deleteBranches: true });
    expect((await manager.listWorktrees()).some((worktree) => (
      path.resolve(worktree.path) === path.resolve(created.worktreePath)
    ))).toBe(false);
    expect(await manager.branchExists(created.branch)).toBe(false);
  });

  it('reports committed and working-tree diffs', async () => {
    const repoRoot = await makeRepoRoot();
    const manager = new WorktreeManager(repoRoot);
    const created = await manager.createWorktree('T-DIFF');
    await commitFile(created.worktreePath, 'committed.txt', 'committed\n');
    await fs.writeFile(path.join(created.worktreePath, 'working.txt'), 'working\n');

    const diff = await manager.getTaskDiff(created.worktreePath, created.baseCommit);
    expect(diff).toContain('committed.txt');
    expect(diff).toContain('committed');
    expect(diff).toContain('working.txt');
  });
});

describe('computeWtreeHash', () => {
  it('is stable across repeated invocations', async () => {
    const repoRoot = await makeRepoRoot();
    const created = await new WorktreeManager(repoRoot).createWorktree('T-HASH');
    const first = await computeWtreeHash(created.worktreePath, created.baseCommit);
    const second = await computeWtreeHash(created.worktreePath, created.baseCommit);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);
  });

  it('changes for committed edits, unstaged edits, and untracked file edits', async () => {
    const repoRoot = await makeRepoRoot();
    const created = await new WorktreeManager(repoRoot).createWorktree('T-HASH-EDITS');
    const original = await computeWtreeHash(created.worktreePath, created.baseCommit);

    await commitFile(created.worktreePath, 'tracked.txt', 'original\n');
    const afterCommit = await computeWtreeHash(created.worktreePath, created.baseCommit);
    expect(afterCommit).not.toBe(original);

    await fs.writeFile(path.join(created.worktreePath, 'tracked.txt'), 'unstaged\n');
    const afterUnstaged = await computeWtreeHash(created.worktreePath, created.baseCommit);
    expect(afterUnstaged).not.toBe(afterCommit);

    await runGit(['add', 'tracked.txt'], created.worktreePath);
    const afterStaged = await computeWtreeHash(created.worktreePath, created.baseCommit);
    expect(afterStaged).not.toBe(afterUnstaged);

    const untrackedPath = path.join(created.worktreePath, 'untracked.bin');
    await fs.writeFile(untrackedPath, 'a');
    const afterUntracked = await computeWtreeHash(created.worktreePath, created.baseCommit);
    expect(afterUntracked).not.toBe(afterStaged);
    await fs.writeFile(untrackedPath, 'b');
    expect(await computeWtreeHash(created.worktreePath, created.baseCommit)).not.toBe(afterUntracked);
  });
});

describe('SafeMerger', () => {
  it('squash-merges two independent tasks while repoRoot stays on main', async () => {
    const repoRoot = await makeRepoRoot();
    const manager = new WorktreeManager(repoRoot);
    const merger = new SafeMerger(repoRoot);
    const mainShaBefore = await manager.getHeadCommit();

    const first = await manager.createWorktree('T-01');
    await commitFile(first.worktreePath, 'feature-a.txt', 'feature A\n');
    const firstRequest = await taskRequest(repoRoot, 'T-01');
    const firstOutcome = await merger.mergeTask(firstRequest);
    expect(firstOutcome).toMatchObject({ status: 'MERGED' });

    const second = await manager.createWorktree('T-02');
    await commitFile(second.worktreePath, 'feature-b.txt', 'feature B\n');
    const secondRequest = await taskRequest(repoRoot, 'T-02');
    const secondOutcome = await merger.mergeTask(secondRequest, async () => ({ passed: true, output: 'ok' }));
    expect(secondOutcome).toMatchObject({ status: 'MERGED' });

    expect(await readIntegrationFile(repoRoot, 'feature-a.txt')).toBe('feature A\n');
    expect(await readIntegrationFile(repoRoot, 'feature-b.txt')).toBe('feature B\n');
    expect(await manager.getCurrentBranch()).toBe('main');
    expect(await manager.getHeadCommit()).toBe(mainShaBefore);
    await expect(fs.access(path.join(repoRoot, 'feature-a.txt'))).rejects.toThrow();
    await expect(fs.access(path.join(repoRoot, 'feature-b.txt'))).rejects.toThrow();
  });

  it('detects merge-tree conflicts and leaves integration untouched', async () => {
    const repoRoot = await makeRepoRoot();
    const manager = new WorktreeManager(repoRoot);
    const merger = new SafeMerger(repoRoot);

    const first = await manager.createWorktree('T-A');
    const second = await manager.createWorktree('T-B');

    await commitFile(first.worktreePath, 'shared.txt', 'version A\n');
    const firstOutcome = await merger.mergeTask(await taskRequest(repoRoot, 'T-A'));
    expect(firstOutcome).toMatchObject({ status: 'MERGED' });
    const integrationShaBefore = await runGit(['rev-parse', 'flashteam/integration'], repoRoot);

    await commitFile(second.worktreePath, 'shared.txt', 'version B\n');

    const check = await merger.checkMergeConflict(second.branch);
    expect(check.hasConflict).toBe(true);
    expect(check.conflictFiles).toContain('shared.txt');

    const outcome = await merger.mergeTask(await taskRequest(repoRoot, 'T-B'));
    expect(outcome).toMatchObject({
      status: 'CONFLICT',
      conflictFiles: ['shared.txt'],
    });
    expect((await runGit(['rev-parse', 'flashteam/integration'], repoRoot)).stdout).toBe(integrationShaBefore.stdout);
  });

  it('rejects hash drift after review', async () => {
    const repoRoot = await makeRepoRoot();
    const manager = new WorktreeManager(repoRoot);
    const created = await manager.createWorktree('T-DRIFT');
    await commitFile(created.worktreePath, 'drift.txt', 'reviewed\n');
    const request = await taskRequest(repoRoot, 'T-DRIFT');
    const integrationShaBefore = (await runGit(['rev-parse', 'flashteam/integration'], repoRoot)).stdout;

    await fs.writeFile(path.join(created.worktreePath, 'drift.txt'), 'changed after review\n');
    await runGit(['add', 'drift.txt'], created.worktreePath);
    await runGit(['commit', '-qm', 'post-review drift'], created.worktreePath);

    const outcome = await new SafeMerger(repoRoot).mergeTask(request);
    expect(outcome.status).toBe('DRIFT_REJECTED');
    if (outcome.status !== 'DRIFT_REJECTED') throw new Error('Expected drift rejection');
    expect(outcome.reason).toBe('Worktree content drifted after verification');
    expect(outcome.expectedHash).toBe(request.expectedWtreeHash);
    expect(outcome.actualHash).not.toBe(request.expectedWtreeHash);
    expect((await runGit(['rev-parse', 'flashteam/integration'], repoRoot)).stdout).toBe(integrationShaBefore);
  });

  it('rejects uncommitted changes even when the hash still matches', async () => {
    const repoRoot = await makeRepoRoot();
    const manager = new WorktreeManager(repoRoot);
    const created = await manager.createWorktree('T-DIRTY');
    await commitFile(created.worktreePath, 'dirty.txt', 'committed\n');
    await fs.writeFile(path.join(created.worktreePath, 'dirty.txt'), 'uncommitted\n');
    const request = await taskRequest(repoRoot, 'T-DIRTY');
    const outcome = await new SafeMerger(repoRoot).mergeTask(request);
    expect(outcome.status).toBe('DRIFT_REJECTED');
    if (outcome.status !== 'DRIFT_REJECTED') throw new Error('Expected drift rejection');
    expect(outcome.reason).toBe('Worktree has uncommitted changes');
  });

  it('rolls back integration when post-merge verification fails', async () => {
    const repoRoot = await makeRepoRoot();
    const manager = new WorktreeManager(repoRoot);
    const created = await manager.createWorktree('T-ROLLBACK');
    await commitFile(created.worktreePath, 'rollback.txt', 'task change\n');
    const request = await taskRequest(repoRoot, 'T-ROLLBACK');
    const previousIntegrationSha = (await runGit(['rev-parse', 'flashteam/integration'], repoRoot)).stdout.trim();

    const outcome = await new SafeMerger(repoRoot).mergeTask(request, async () => ({
      passed: false,
      output: 'verification failed by design',
    }));

    expect(outcome).toEqual({
      status: 'ROLLBACK_TEST_FAILED',
      output: 'verification failed by design',
      restoredCommit: previousIntegrationSha,
    });
    expect((await runGit(['rev-parse', 'flashteam/integration'], repoRoot)).stdout.trim()).toBe(previousIntegrationSha);
    await expect(fs.access(path.join(repoRoot, '.flashteam', 'worktrees', '__merge__'))).rejects.toThrow();
  });

  it('merges directly when the repository is already on the integration branch', async () => {
    const repoRoot = await makeRepoRoot();
    const manager = new WorktreeManager(repoRoot);
    await manager.ensureIntegrationBranch();
    await runGit(['checkout', 'flashteam/integration'], repoRoot);

    const created = await manager.createWorktree('T-DIRECT');
    await commitFile(created.worktreePath, 'direct.txt', 'direct merge\n');

    const outcome = await new SafeMerger(repoRoot).mergeTask(await taskRequest(repoRoot, 'T-DIRECT'));
    expect(outcome).toMatchObject({ status: 'MERGED', integrationBranch: 'flashteam/integration' });
    expect((await fs.readFile(path.join(repoRoot, 'direct.txt'), 'utf8')).trim()).toBe('direct merge');
  });
});

describe('withWindowsRetry', () => {
  it('retries transient EBUSY errors and succeeds', async () => {
    let attempts = 0;
    const result = await withWindowsRetry(async () => {
      attempts += 1;
      if (attempts < 3) {
        const error = new Error('resource busy') as NodeJS.ErrnoException;
        error.code = 'EBUSY';
        throw error;
      }
      return 'done';
    }, [1, 1]);
    expect(result).toBe('done');
    expect(attempts).toBe(3);
  });
});
