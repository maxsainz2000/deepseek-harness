import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { Session } from '@deepseek-ai/dsh-session';
import type { ScopeRegistry } from '../gates/scope-guard.js';
import { runGit } from '../git/worktree.js';
import type { FlashTeamOrchestrator } from '../roles/orchestrator.js';
import type { BoardEventBus } from '../state/board.js';
import type { StateStore } from '../state/store.js';
import { buildCoordinatorSystemPrompt } from '../roles/prompts.js';
import type { SafeMerger } from '../git/merger.js';
import type { StallWatchdog } from '../gates/monitor.js';
import type { WorktreeManager } from '../git/worktree.js';
import type { SteerableAgent } from '../gates/evidence-runner.js';
import type { TurnStoppingGate } from '../gates/evidence-runner.js';

export interface FlashTeamRepoSession {
  repoRoot: string;
  store: StateStore;
  board: BoardEventBus;
  worktrees: WorktreeManager;
  merger: SafeMerger;
  watchdog: StallWatchdog;
  orchestrator: FlashTeamOrchestrator;
  scopeRegistry: ScopeRegistry;
  turnStoppingGate: TurnStoppingGate;
  coordinatorAgent?: Agent;
  ownerAgentId?: string;
}

export interface SlashCommandRuntime {
  getSession(agent: Agent): FlashTeamRepoSession | undefined;
  ensureSession(agent: Agent): Promise<FlashTeamRepoSession>;
  resolveSessionOwnerId(agent: Agent): string | undefined;
}

const COMMAND_DEFINITIONS: ReadonlyArray<Omit<CommandDefinition, 'handler'>> = [
  {
    name: 'ft-start',
    description: 'Initializes `.flashteam/`, creates `flashteam/integration`, activates Coordinator mode.',
    input: { hint: '<goal>' },
  },
  {
    name: 'ft-status',
    description: 'Renders compact tabular status of all tasks, rounds, and active worktrees directly from `tasks.json`.',
  },
  {
    name: 'ft-board',
    description: 'Prints the last N entries from `.flashteam/board.jsonl`.',
    input: { hint: '[limit]' },
  },
  {
    name: 'ft-merge',
    description: "Fast-forwards or opens diff summary from `flashteam/integration` into the user's base branch after human review.",
  },
  {
    name: 'ft-abort',
    description: 'Safely terminates active workers, prunes `.flashteam/worktrees/*`, preserves `STATE.md` and logs.',
  },
];

function success(text: string): CommandResult {
  return { kind: 'success', text };
}

function failure(text: string): CommandResult {
  return { kind: 'error', text };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function repoRootFor(agent: Agent): string {
  const cwd = (agent as Agent & { session?: Session }).session?.header?.cwd;
  return cwd === undefined || cwd.trim().length === 0 ? process.cwd() : cwd;
}

function parseGoal(rawInput: string): string {
  return rawInput.trim();
}

function parseLimit(rawInput: string): number {
  const parsed = Number.parseInt(rawInput.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 20;
  return Math.min(parsed, 200);
}

function textContentBlocks(message: string): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: message }];
}

async function readExistingSolutions(repoRoot: string): Promise<string[]> {
  const solutionsDir = path.join(repoRoot, 'docs', 'solutions');
  try {
    const entries = await fs.readdir(solutionsDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => path.posix.join('docs', 'solutions', entry.name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function activateCoordinator(
  runtime: SlashCommandRuntime,
  agent: Agent,
  session: FlashTeamRepoSession,
  goal: string,
): Promise<void> {
  runtime.getSession(agent);
  session.coordinatorAgent = agent;
  session.scopeRegistry.bind(agent.id, {
    role: 'coordinator',
    repoRoot: session.repoRoot,
  });

  const contextPredicates = await session.store.readContextPredicates();
  const existingSolutions = await readExistingSolutions(session.repoRoot);
  if (session.coordinatorAgent !== undefined && session.coordinatorAgent.id !== agent.id) {
    throw new Error('FlashTeam is already active for another coordinator agent');
  }
  const prompt = buildCoordinatorSystemPrompt({
    goal,
    repoRoot: session.repoRoot,
    contextPredicates,
    existingSolutions,
  });
  const steerable = agent as Agent & SteerableAgent;
  steerable.steer(createUserMessage({
    content: textContentBlocks(`${prompt}\n\nSubmit the plan with ft_plan_submit.`),
    source: { kind: 'user' },
  }));
  session.coordinatorAgent = agent;
  session.ownerAgentId = runtime.resolveSessionOwnerId(agent);
}

async function handleStart(
  runtime: SlashCommandRuntime,
  invocation: CommandInvocation,
): Promise<CommandResult> {
  const goal = parseGoal(invocation.rawInput);
  if (goal.length === 0) return failure('Usage: /ft-start <goal>');

  try {
    const session = await runtime.ensureSession(invocation.agent);
    const ledger = await session.store.readLedger();
    await activateCoordinator(runtime, invocation.agent, session, goal);
    return success(
      `FlashTeam started for: ${goal}\nRun: ${ledger.runId}\nIntegration branch: ${ledger.integrationBranch}`,
    );
  } catch (error) {
    return failure(`FlashTeam start failed: ${errorMessage(error)}`);
  }
}

function formatStatus(rows: Array<{ id: string; status: string; round: number; worktree?: string }>): string {
  if (rows.length === 0) return 'No FlashTeam tasks have been submitted.';
  const lines = [
    '| Task | Status | Round | Worktree |',
    '| --- | --- | ---: | --- |',
    ...rows.map((row) => `| ${row.id} | ${row.status} | ${row.round} | ${row.worktree ?? '-'} |`),
  ];
  return lines.join('\n');
}

async function handleStatus(
  runtime: SlashCommandRuntime,
  invocation: CommandInvocation,
): Promise<CommandResult> {
  try {
    const session = runtime.getSession(invocation.agent) ?? await runtime.ensureSession(invocation.agent);
    const ledger = await session.store.readLedger();
    const rows = Object.values(ledger.tasks)
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((task) => ({
        id: task.id,
        status: task.status,
        round: task.reviewRound,
        worktree: task.worktreePath,
      }));
    return success(`${await session.orchestrator.getStatusSummary()}\n${formatStatus(rows)}`);
  } catch (error) {
    return failure(`FlashTeam status failed: ${errorMessage(error)}`);
  }
}

async function handleBoard(
  runtime: SlashCommandRuntime,
  invocation: CommandInvocation,
): Promise<CommandResult> {
  try {
    const session = runtime.getSession(invocation.agent) ?? await runtime.ensureSession(invocation.agent);
    const events = await session.board.readTail(parseLimit(invocation.rawInput));
    if (events.length === 0) return success('FlashTeam board is empty.');
    const lines = events.map((event) =>
      `#${event.seq} [${event.kind}] ${event.from} -> ${event.to}${event.taskId === undefined ? '' : ` (${event.taskId})`}: ${event.summary}`);
    return success(lines.join('\n'));
  } catch (error) {
    return failure(`FlashTeam board failed: ${errorMessage(error)}`);
  }
}

async function handleMerge(
  runtime: SlashCommandRuntime,
  invocation: CommandInvocation,
): Promise<CommandResult> {
  try {
    const session = runtime.getSession(invocation.agent) ?? await runtime.ensureSession(invocation.agent);
    const ledger = await session.store.readLedger();
    const baseBranch = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], session.repoRoot)).stdout.trim();
    const divergence = await runGit(
      ['rev-list', '--left-right', '--count', `${baseBranch}...${ledger.integrationBranch}`],
      session.repoRoot,
      { allowNonZero: true },
    );

    if (divergence.exitCode !== 0) {
      return success(
        `Integration branch ${ledger.integrationBranch} does not exist yet.\n` +
        `Use /ft-start <goal> to initialize FlashTeam. ${divergence.stderr.trim()}`.trim(),
      );
    }

    if (invocation.rawInput.trim().length === 0) {
      const [baseOnly = '0', integrationOnly = '0'] = divergence.stdout.trim().split(/\s+/);
      return success(
        `Base branch: ${baseBranch}\n` +
        `Integration branch: ${ledger.integrationBranch}\n` +
        `Commits only on base: ${baseOnly}\n` +
        `Commits only on integration: ${integrationOnly}\n` +
        `Run /ft-merge ff to fast-forward ${baseBranch}.`,
      );
    }

    const mode = invocation.rawInput.trim().toLowerCase();
    if (mode !== 'ff' && mode !== 'fast-forward') {
      return failure('Usage: /ft-merge [ff]');
    }

    const [baseOnly = '0'] = divergence.stdout.trim().split(/\s+/);
    if (baseOnly !== '0') {
      return failure(`Cannot fast-forward: ${baseBranch} has commits not present on ${ledger.integrationBranch}.`);
    }

    await runGit(['merge', '--ff-only', ledger.integrationBranch], session.repoRoot);
    return success(`Fast-forwarded ${baseBranch} to ${ledger.integrationBranch}.`);
  } catch (error) {
    return failure(`FlashTeam merge failed: ${errorMessage(error)}`);
  }
}

async function handleAbort(
  runtime: SlashCommandRuntime,
  invocation: CommandInvocation,
): Promise<CommandResult> {
  try {
    const session = runtime.getSession(invocation.agent) ?? await runtime.ensureSession(invocation.agent);
    await session.orchestrator.abortRun();
    if (session.coordinatorAgent !== undefined) {
      session.scopeRegistry.unbind(session.coordinatorAgent.id);
      session.coordinatorAgent = undefined;
    }
    return success('FlashTeam aborted. State and logs were preserved; worktrees were pruned.');
  } catch (error) {
    return failure(`FlashTeam abort failed: ${errorMessage(error)}`);
  }
}

export function registerSlashCommands(
  ctx: { commands: { register(definition: CommandDefinition): () => void } },
  runtime: SlashCommandRuntime,
): () => void {
  const handlers: Record<string, (invocation: CommandInvocation) => Promise<CommandResult>> = {
    'ft-start': (invocation) => handleStart(runtime, invocation),
    'ft-status': (invocation) => handleStatus(runtime, invocation),
    'ft-board': (invocation) => handleBoard(runtime, invocation),
    'ft-merge': (invocation) => handleMerge(runtime, invocation),
    'ft-abort': (invocation) => handleAbort(runtime, invocation),
  };

  const disposers = COMMAND_DEFINITIONS.map((definition) => {
    const handler = handlers[definition.name];
    if (handler === undefined) throw new Error(`Missing FlashTeam command handler: ${definition.name}`);
    return ctx.commands.register({ ...definition, handler });
  });

  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}
