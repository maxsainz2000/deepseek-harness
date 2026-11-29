import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Stats } from 'node:fs';
import type { GateReceipt, TaskLedger } from '../types.js';
import { GateReceiptSchema, TaskLedgerSchema } from '../types.js';

export class CasConflictError extends Error {
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor(expectedVersion: number, actualVersion: number) {
    super(`CAS conflict: expected ledger version ${expectedVersion}, found ${actualVersion}`);
    this.name = 'CasConflictError';
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}

function isRetryableRenameError(error: unknown): boolean {
  if (!isNodeError(error)) return false;
  return error.code === 'EPERM' || error.code === 'EBUSY' || error.code === 'EACCES';
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function atomicWriteFile(targetPath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmpPath, content, 'utf8');

  const backoffs = [50, 150, 300];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(tmpPath, targetPath);
      return;
    } catch (error) {
      if (!isRetryableRenameError(error) || attempt >= backoffs.length) {
        await fs.unlink(tmpPath).catch(() => undefined);
        throw error;
      }
      await delay(backoffs[attempt]!);
    }
  }
}

function isSafeFilename(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value);
}

export class StateStore {
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly ledgerPath: string;
  readonly boardPath: string;
  readonly stateMdPath: string;
  readonly contextMdPath: string;

  private mutex: Promise<unknown> = Promise.resolve();

  constructor(repoRoot: string) {
    this.repoRoot = path.resolve(repoRoot);
    this.stateDir = path.join(this.repoRoot, '.flashteam');
    this.ledgerPath = path.join(this.stateDir, 'tasks.json');
    this.boardPath = path.join(this.stateDir, 'board.jsonl');
    this.stateMdPath = path.join(this.stateDir, 'STATE.md');
    this.contextMdPath = path.join(this.stateDir, 'CONTEXT.md');
  }

  async init(): Promise<void> {
    await Promise.all([
      fs.mkdir(this.stateDir, { recursive: true }),
      fs.mkdir(path.join(this.stateDir, 'briefs'), { recursive: true }),
      fs.mkdir(path.join(this.stateDir, 'receipts'), { recursive: true }),
      fs.mkdir(path.join(this.stateDir, 'worktrees'), { recursive: true }),
    ]);
  }

  async ledgerExists(): Promise<boolean> {
    try {
      await fs.access(this.ledgerPath);
      return true;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async initLedger(runId: string, integrationBranch = 'flashteam/integration'): Promise<TaskLedger> {
    const ledger: TaskLedger = {
      schemaVersion: 1,
      runId,
      integrationBranch,
      version: 0,
      tasks: {},
    };
    const validated = TaskLedgerSchema.parse(ledger);
    await atomicWriteFile(this.ledgerPath, JSON.stringify(validated, null, 2));
    return validated;
  }

  async readLedger(): Promise<TaskLedger> {
    const content = await fs.readFile(this.ledgerPath, 'utf8');
    return TaskLedgerSchema.parse(JSON.parse(content));
  }

  async updateLedgerCas(
    expectedVersion: number,
    mutator: (ledger: TaskLedger) => TaskLedger | void,
  ): Promise<TaskLedger> {
    const operation = this.mutex.then(async () => {
      const current = await this.readLedger();
      if (current.version !== expectedVersion) {
        throw new CasConflictError(expectedVersion, current.version);
      }

      const draft = structuredClone(current);
      const mutated = mutator(draft);
      const next = TaskLedgerSchema.parse(mutated ?? draft);
      next.version = current.version + 1;
      const validated = TaskLedgerSchema.parse(next);
      await atomicWriteFile(this.ledgerPath, JSON.stringify(validated, null, 2));
      return validated;
    });

    this.mutex = operation.catch(() => undefined);
    return operation;
  }

  async writeBrief(taskId: string, content: string): Promise<string> {
    if (!isSafeFilename(taskId)) {
      throw new Error(`Unsafe brief task id: ${taskId}`);
    }
    const relativePath = path.posix.join('.flashteam', 'briefs', `${taskId}.md`);
    await atomicWriteFile(path.join(this.repoRoot, relativePath), content);
    return relativePath;
  }

  async writeReceipt(receipt: GateReceipt): Promise<string> {
    const validated = GateReceiptSchema.parse(receipt);
    if (!isSafeFilename(validated.taskId) || !isSafeFilename(String(validated.round))) {
      throw new Error(`Unsafe receipt path for task ${validated.taskId}`);
    }
    const relativePath = path.posix.join(
      '.flashteam',
      'receipts',
      `${validated.taskId}-${validated.round}.json`,
    );
    await atomicWriteFile(
      path.join(this.repoRoot, relativePath),
      JSON.stringify(validated, null, 2),
    );
    return relativePath;
  }

  async readReceipt(relativePath: string): Promise<GateReceipt> {
    const resolved = path.resolve(this.repoRoot, relativePath);
    const relative = path.relative(this.repoRoot, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`Receipt path escapes repository root: ${relativePath}`);
    }
    const content = await fs.readFile(resolved, 'utf8');
    return GateReceiptSchema.parse(JSON.parse(content));
  }

  async writeStateMarkdown(content: string): Promise<string> {
    const relativePath = '.flashteam/STATE.md';
    await atomicWriteFile(path.join(this.repoRoot, relativePath), content);
    return relativePath;
  }

  async readContextPredicates(): Promise<string> {
    try {
      return await fs.readFile(this.contextMdPath, 'utf8');
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return '';
      throw error;
    }
  }

  async ensureGitIgnored(): Promise<void> {
    const gitDir = path.join(this.repoRoot, '.git');
    let stat: Stats;
    try {
      stat = await fs.stat(gitDir);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return;
      throw error;
    }
    if (!stat.isDirectory()) return;

    const excludePath = path.join(gitDir, 'info', 'exclude');
    await fs.mkdir(path.dirname(excludePath), { recursive: true });
    let content = '';
    try {
      content = await fs.readFile(excludePath, 'utf8');
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }

    const lines = content.split(/\r?\n/);
    if (lines.some((line) => line.trim() === '.flashteam/')) return;
    const prefix = content.length === 0 || content.endsWith('\n') ? '' : '\n';
    await atomicWriteFile(excludePath, `${content}${prefix}.flashteam/\n`);
  }
}
