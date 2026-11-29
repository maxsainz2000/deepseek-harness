import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Dirent } from 'node:fs';

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const SAFE_TASK_ID = /^[A-Za-z0-9_-]+$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/i;

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function normalizeGitOutput(value: string): string {
  return value.replace(/\r\n/g, '\n');
}

export function runGit(
  args: readonly string[],
  cwd: string,
  options?: { allowNonZero?: boolean; signal?: AbortSignal },
): Promise<GitCommandResult> {
  const execOptions: {
    cwd: string;
    windowsHide: boolean;
    maxBuffer: number;
    signal?: AbortSignal;
  } = {
    cwd,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  };
  if (options?.signal !== undefined) execOptions.signal = options.signal;

  return new Promise((resolve, reject) => {
    execFile('git', [...args], execOptions, (error, stdout, stderr) => {
      if (options?.signal?.aborted === true) {
        reject(error ?? new Error(`git ${args.join(' ')} was aborted`));
        return;
      }
      const result: GitCommandResult = {
        stdout: normalizeGitOutput(String(stdout)),
        stderr: normalizeGitOutput(String(stderr)),
        exitCode: error && typeof error.code === 'number' ? error.code : error ? 1 : 0,
      };
      if (!error || options?.allowNonZero === true) {
        resolve(result);
        return;
      }

      const details = [
        `git ${args.join(' ')} failed in ${cwd} with exit code ${result.exitCode}`,
        result.stderr.trim(),
        toErrorMessage(error),
      ].filter(Boolean);
      const wrapped = new Error(details.join(': '));
      (wrapped as Error & { gitResult?: GitCommandResult }).gitResult = result;
      reject(wrapped);
    });
  });
}

function isWindowsLockError(error: unknown): boolean {
  if (error instanceof Error) {
    const nodeCode = (error as NodeJS.ErrnoException).code;
    if (
      nodeCode === 'EBUSY'
      || nodeCode === 'EPERM'
      || nodeCode === 'EACCES'
      || nodeCode === 'ENOTEMPTY'
    ) {
      return true;
    }
    if (/Permission denied|Device or resource busy|cannot unlink|failed to remove/i.test(error.message)) {
      return true;
    }
    const nested = (error as Error & { gitResult?: GitCommandResult }).gitResult;
    if (nested && /Permission denied|Device or resource busy|cannot unlink|failed to remove/i.test(nested.stderr)) {
      return true;
    }
  }
  return typeof error === 'string'
    && /Permission denied|Device or resource busy|cannot unlink|failed to remove/i.test(error);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function withWindowsRetry<Result>(
  operation: () => Promise<Result>,
  delaysMs: readonly number[] = [200, 600, 1500],
): Promise<Result> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isWindowsLockError(error) || attempt >= delaysMs.length) throw error;
      await delay(delaysMs[attempt]!);
    }
  }
}

export interface WorktreeInfo {
  path: string;
  head: string;
  branch?: string;
}

export interface CreatedWorktree {
  taskId: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
}

function validateTaskId(taskId: string): void {
  if (!SAFE_TASK_ID.test(taskId)) {
    throw new Error(`Unsafe task id: ${taskId}`);
  }
}

function parseHead(stdout: string): string {
  const head = stdout.trim();
  if (!COMMIT_SHA.test(head)) {
    throw new Error(`Expected a 40-character commit SHA, got: ${JSON.stringify(stdout)}`);
  }
  return head.toLowerCase();
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export class WorktreeManager {
  readonly repoRoot: string;
  readonly integrationBranch: string;

  constructor(repoRoot: string, integrationBranch = 'flashteam/integration') {
    this.repoRoot = path.resolve(repoRoot);
    this.integrationBranch = integrationBranch;
  }

  async getCurrentBranch(cwd?: string): Promise<string> {
    const result = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd ?? this.repoRoot);
    return result.stdout.trim();
  }

  async getHeadCommit(cwd?: string): Promise<string> {
    const result = await runGit(['rev-parse', 'HEAD'], cwd ?? this.repoRoot);
    return parseHead(result.stdout);
  }

  async branchExists(branch: string): Promise<boolean> {
    const result = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], this.repoRoot, {
      allowNonZero: true,
    });
    return result.exitCode === 0;
  }

  async ensureIntegrationBranch(baseRef?: string): Promise<string> {
    if (!(await this.branchExists(this.integrationBranch))) {
      await runGit(['branch', this.integrationBranch, baseRef ?? 'HEAD'], this.repoRoot);
    }
    const result = await runGit(['rev-parse', this.integrationBranch], this.repoRoot);
    return parseHead(result.stdout);
  }

  worktreePathFor(taskId: string): string {
    validateTaskId(taskId);
    return path.join(this.repoRoot, '.flashteam', 'worktrees', taskId);
  }

  branchFor(taskId: string): string {
    validateTaskId(taskId);
    return `flashteam/${taskId}`;
  }

  async createWorktree(taskId: string): Promise<CreatedWorktree> {
    validateTaskId(taskId);
    const baseCommit = await this.ensureIntegrationBranch();
    const branch = this.branchFor(taskId);
    const worktreePath = this.worktreePathFor(taskId);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(
      ['worktree', 'add', '-b', branch, worktreePath, this.integrationBranch],
      this.repoRoot,
    );
    return { taskId, worktreePath, branch, baseCommit };
  }

  async removeWorktree(taskId: string, options?: { deleteBranch?: boolean }): Promise<void> {
    validateTaskId(taskId);
    const worktreePath = this.worktreePathFor(taskId);
    const branch = this.branchFor(taskId);

    if (await pathExists(worktreePath)) {
      await withWindowsRetry(() => runGit(
        ['worktree', 'remove', '--force', worktreePath],
        this.repoRoot,
      ));
    }

    if (await pathExists(worktreePath)) {
      await withWindowsRetry(() => fs.rm(worktreePath, { recursive: true, force: true }));
      await withWindowsRetry(() => runGit(['worktree', 'prune'], this.repoRoot));
    }

    if (options?.deleteBranch === true && await this.branchExists(branch)) {
      await withWindowsRetry(() => runGit(['branch', '-D', branch], this.repoRoot));
    }
  }

  async listWorktrees(): Promise<WorktreeInfo[]> {
    const result = await runGit(['worktree', 'list', '--porcelain'], this.repoRoot);
    const worktrees: WorktreeInfo[] = [];
    let current: { path?: string; head?: string; branch?: string } = {};

    const flush = (): void => {
      if (current.path === undefined || current.head === undefined) return;
      const info: WorktreeInfo = { path: current.path, head: current.head };
      if (current.branch !== undefined) info.branch = current.branch;
      worktrees.push(info);
      current = {};
    };

    for (const line of result.stdout.split(/\r?\n/)) {
      if (line === '') {
        flush();
      } else if (line.startsWith('worktree ')) {
        current.path = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        current.head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        const branchRef = line.slice('branch '.length).trim();
        current.branch = branchRef.startsWith('refs/heads/')
          ? branchRef.slice('refs/heads/'.length)
          : branchRef;
      }
    }
    flush();
    return worktrees;
  }

  async pruneAllFlashTeamWorktrees(options?: { deleteBranches?: boolean }): Promise<void> {
    const worktreesRoot = path.join(this.repoRoot, '.flashteam', 'worktrees');
    let entries: Dirent[];
    try {
      entries = await fs.readdir(worktreesRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') entries = [];
      else throw error;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '__merge__') continue;
      if (!SAFE_TASK_ID.test(entry.name)) continue;
      await this.removeWorktree(entry.name, { deleteBranch: options?.deleteBranches === true });
    }
    await withWindowsRetry(() => runGit(['worktree', 'prune'], this.repoRoot));
  }

  async getTaskDiff(worktreePath: string, baseCommit: string): Promise<string> {
    const committed = await runGit(['diff', `${baseCommit}..HEAD`], worktreePath);
    const workingTree = await runGit(['diff'], worktreePath);
    const untracked = await runGit(['status', '--porcelain', '-uall'], worktreePath);
    return committed.stdout + workingTree.stdout + untracked.stdout;
  }
}
