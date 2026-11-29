import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { verifyWtreeHash } from './fingerprint.js';
import { runGit, withWindowsRetry } from './worktree.js';

export interface MergeConflictCheck {
  hasConflict: boolean;
  treeHash?: string;
  conflictFiles: string[];
  rawOutput: string;
}

export interface MergeTaskRequest {
  taskId: string;
  branch: string;
  worktreePath: string;
  baseCommit: string;
  expectedWtreeHash: string;
  commitMessage?: string;
}

export type PostMergeVerifier = (mergeDir: string) => Promise<{ passed: boolean; output: string }>;

export type MergeOutcome =
  | { status: 'MERGED'; commitSha: string; integrationBranch: string }
  | { status: 'DRIFT_REJECTED'; expectedHash: string; actualHash: string; reason: string }
  | { status: 'CONFLICT'; conflictFiles: string[]; rawOutput: string }
  | { status: 'ROLLBACK_TEST_FAILED'; output: string; restoredCommit: string };

function parseConflictFiles(rawOutput: string): string[] {
  const files = new Set<string>();
  for (const line of rawOutput.split(/\r?\n/)) {
    const trimmed = line.trim();
    const mergeMatch = /^CONFLICT \([^)]*\): Merge conflict in (.+)$/.exec(trimmed);
    if (mergeMatch !== null) {
      files.add(mergeMatch[1]!.trim());
      continue;
    }
    const deleteMatch = /^CONFLICT \([^)]*\): (.+?) deleted in /.exec(trimmed);
    if (deleteMatch !== null) files.add(deleteMatch[1]!.trim());
  }
  return [...files].sort();
}

async function revParse(cwd: string, revision: string): Promise<string> {
  const result = await runGit(['rev-parse', revision], cwd);
  return result.stdout.trim().toLowerCase();
}

async function hasStagedChanges(cwd: string): Promise<boolean> {
  const result = await runGit(['diff', '--cached', '--quiet'], cwd, { allowNonZero: true });
  return result.exitCode !== 0;
}

export class SafeMerger {
  readonly repoRoot: string;
  readonly integrationBranch: string;

  constructor(repoRoot: string, integrationBranch = 'flashteam/integration') {
    this.repoRoot = path.resolve(repoRoot);
    this.integrationBranch = integrationBranch;
  }

  async checkMergeConflict(branch: string): Promise<MergeConflictCheck> {
    const result = await runGit(
      ['merge-tree', '--write-tree', this.integrationBranch, branch],
      this.repoRoot,
      { allowNonZero: true },
    );
    const rawOutput = `${result.stdout}${result.stderr}`;
    if (result.exitCode === 0) {
      return {
        hasConflict: false,
        treeHash: result.stdout.trim().split(/\r?\n/)[0] ?? '',
        conflictFiles: [],
        rawOutput,
      };
    }
    return {
      hasConflict: true,
      conflictFiles: parseConflictFiles(rawOutput),
      rawOutput,
    };
  }

  async mergeTask(request: MergeTaskRequest, verifyPostMerge?: PostMergeVerifier): Promise<MergeOutcome> {
    const { matches, actualHash } = await verifyWtreeHash(
      request.worktreePath,
      request.baseCommit,
      request.expectedWtreeHash,
    );
    if (!matches) {
      return {
        status: 'DRIFT_REJECTED',
        expectedHash: request.expectedWtreeHash,
        actualHash,
        reason: 'Worktree content drifted after verification',
      };
    }

    const status = await runGit(['status', '--porcelain'], request.worktreePath);
    if (status.stdout.trim() !== '') {
      return {
        status: 'DRIFT_REJECTED',
        expectedHash: request.expectedWtreeHash,
        actualHash,
        reason: 'Worktree has uncommitted changes',
      };
    }

    const conflictCheck = await this.checkMergeConflict(request.branch);
    if (conflictCheck.hasConflict) {
      return {
        status: 'CONFLICT',
        conflictFiles: conflictCheck.conflictFiles,
        rawOutput: conflictCheck.rawOutput,
      };
    }

    const previousIntegrationSha = await revParse(this.repoRoot, this.integrationBranch);
    const currentBranch = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], this.repoRoot)).stdout.trim();

    if (currentBranch === this.integrationBranch) {
      return this.mergeInDirectory(
        this.repoRoot,
        request,
        previousIntegrationSha,
        verifyPostMerge,
      );
    }

    const mergeDir = path.join(this.repoRoot, '.flashteam', 'worktrees', '__merge__');
    await fs.mkdir(path.dirname(mergeDir), { recursive: true });
    await withWindowsRetry(() => runGit(
      ['worktree', 'add', '--force', mergeDir, this.integrationBranch],
      this.repoRoot,
    ));
    try {
      return await this.mergeInDirectory(
        mergeDir,
        request,
        previousIntegrationSha,
        verifyPostMerge,
      );
    } finally {
      await this.removeMergeWorktree(mergeDir);
    }
  }

  private async mergeInDirectory(
    mergeDir: string,
    request: MergeTaskRequest,
    previousIntegrationSha: string,
    verifyPostMerge?: PostMergeVerifier,
  ): Promise<MergeOutcome> {
    await runGit(['merge', '--squash', request.branch], mergeDir);
    if (await hasStagedChanges(mergeDir)) {
      await runGit(
        ['commit', '-m', request.commitMessage ?? `flashteam: merge ${request.taskId}`],
        mergeDir,
      );
    } else {
      await runGit(['reset'], mergeDir);
    }

    if (verifyPostMerge !== undefined) {
      const verification = await verifyPostMerge(mergeDir);
      if (!verification.passed) {
        await runGit(['reset', '--hard', previousIntegrationSha], mergeDir);
        return {
          status: 'ROLLBACK_TEST_FAILED',
          output: verification.output,
          restoredCommit: previousIntegrationSha,
        };
      }
    }

    const commitSha = await revParse(mergeDir, 'HEAD');
    return {
      status: 'MERGED',
      commitSha,
      integrationBranch: this.integrationBranch,
    };
  }

  private async removeMergeWorktree(mergeDir: string): Promise<void> {
    await withWindowsRetry(() => runGit(['worktree', 'remove', '--force', mergeDir], this.repoRoot, {
      allowNonZero: true,
    }));
    try {
      await fs.access(mergeDir);
      await withWindowsRetry(() => fs.rm(mergeDir, { recursive: true, force: true }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await withWindowsRetry(() => runGit(['worktree', 'prune'], this.repoRoot));
  }
}
