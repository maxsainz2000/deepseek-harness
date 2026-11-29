import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { ToolDefinition, ToolGuard, ToolRunContext } from '@deepseek-ai/dsh-tools';
import { afterEach, describe, expect, it } from 'vitest';
import { apply, clampStatusLine, FlashTeamRuntimeManager } from '../src/index.js';
import { ScopeRegistry } from '../src/gates/scope-guard.js';
import type { FlashTeamPluginContext } from '../src/index.js';
import { runGit } from '../src/git/worktree.js';
import type { PlanTaskInput } from '../src/types.js';

interface Hooks {
  dispose: Array<() => void>;
  turnStopping: Array<(payload: {
    agent: Agent;
    turn: number;
    signal?: AbortSignal;
  }) => Promise<void> | void>;
  agentCreated: Array<(payload: { agent: Agent }) => void>;
}

interface Harness {
  ctx: FlashTeamPluginContext;
  pluginConfig: { verifyCommand: string; testCountRegex: string; maxConcurrency: number };
  commands: Map<string, CommandDefinition>;
  tools: Map<string, ToolDefinition>;
  hooks: Hooks;
  guards: ToolGuard[];
  projections: unknown[];
  guardsCalled: number;
  dispose: () => void;
  repoRoot: string;
  agent: Agent & { steer: (message: unknown) => void };
  scopeRegistry: ScopeRegistry;
}

const tempDirectories: string[] = [];

function fakeAgent(repoRoot: string, id: string): Agent & { steer: (message: unknown) => void } {
  const steered: unknown[] = [];
  return {
    id,
    session: { header: { cwd: repoRoot } },
    steer(message: unknown): void {
      steered.push(message);
    },
    steered,
  } as unknown as Agent & { steer: (message: unknown) => void };
}

function invocation(agent: Agent, rawInput: string): CommandInvocation {
  return {
    commandId: 'command-1' as CommandInvocation['commandId'],
    agent,
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  };
}

function toolContext(agent: Agent, args: unknown): ToolRunContext {
  return {
    callId: 'call-1',
    rootCallId: 'call-1',
    name: 'test-tool',
    arguments: args,
    agent,
    signal: new AbortController().signal,
    token: Symbol('token') as ToolRunContext['token'],
    deferContext(): void {},
    concludeTurn(): void {},
  };
}

async function makeRepoRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flashteam-plugin-'));
  tempDirectories.push(root);
  await runGit(['init', '-q', '-b', 'main'], root);
  await runGit(['config', 'user.name', 'FlashTeam Test'], root);
  await runGit(['config', 'user.email', 'test@example.com'], root);
  await fs.writeFile(path.join(root, 'README.md'), 'initial\n');
  await runGit(['add', '.'], root);
  await runGit(['commit', '-qm', 'initial'], root);
  return root;
}

function makeHarness(repoRoot: string, pluginConfig: Harness['pluginConfig'] = {
  verifyCommand: 'node test.mjs',
  testCountRegex: '(\\d+)\\s+passed',
  maxConcurrency: 1,
}): Harness {
  const commands = new Map<string, CommandDefinition>();
  const tools = new Map<string, ToolDefinition>();
  const guards: ToolGuard[] = [];
  const projections: unknown[] = [];
  const hooks: Hooks = { dispose: [], turnStopping: [], agentCreated: [] };
  let guardsCalled = 0;
  const childOwners = new Map<string, string>();
  const scopeRegistry = new ScopeRegistry();

  const ctx: FlashTeamPluginContext = {
    commands: {
      register(definition: CommandDefinition): () => void {
        commands.set(definition.name, definition);
        return () => commands.delete(definition.name);
      },
    },
    tools: {
      register(definition: ToolDefinition): () => void {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
      guard(guard: ToolGuard): () => void {
        guards.push((...args) => {
          guardsCalled += 1;
          return guard(...(args as Parameters<ToolGuard>));
        });
        return () => guards.splice(guards.indexOf(guard), 1);
      },
    },
    sessionProjections: {
      async register(definition: unknown): Promise<unknown> {
        projections.push(definition);
        return definition;
      },
    },
    subagents: {
      async startActivation(): Promise<{ childId: string; dispose(): Promise<void> }> {
        const childId = `mock-agent-${Math.random().toString(36).slice(2)}`;
        childOwners.set(childId, fakeAgent(repoRoot, 'coordinator-1').id);
        return {
          childId,
          async dispose(): Promise<void> {},
        };
      },
    },
    sessions: {},
    childOwners,
    scopeRegistry,
    on(event: string, listener: never): () => boolean {
      const bucket = event === 'dispose'
        ? hooks.dispose
        : event === 'agent/turn-stopping'
          ? hooks.turnStopping
          : event === 'agent/created'
            ? hooks.agentCreated
            : undefined;
      if (bucket === undefined) return () => false;
      (bucket as unknown[]).push(listener);
      return () => {
        const index = bucket.indexOf(listener as never);
        if (index < 0) return false;
        bucket.splice(index, 1);
        return true;
      };
    },
  } as FlashTeamPluginContext;

  const dispose = apply(ctx, pluginConfig, scopeRegistry);
  return {
    ctx,
    pluginConfig,
    commands,
    tools,
    hooks,
    guards,
    projections,
    get guardsCalled() { return guardsCalled; },
    dispose,
    repoRoot,
    agent: fakeAgent(repoRoot, 'coordinator-1'),
    scopeRegistry,
  };
}

function planTask(taskId: string): PlanTaskInput {
  return {
    id: taskId,
    title: `Implement ${taskId}`,
    briefPath: `.flashteam/briefs/${taskId}.md`,
    dependsOn: [],
    writeScopes: ['src/**'],
    acceptanceCriteria: ['src/index.ts exports a deterministic value'],
  };
}

async function settlePluginTasks(): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function expectSuccess(result: CommandResult): string {
  if (result.kind !== 'success') throw new Error(result.text);
  return result.text ?? '';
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

describe('dsh-flashteam plugin integration', () => {
  it('registers all five slash commands and all six tools using the supplied config', () => {
    const harness = makeHarness('<unused>');
    expect(harness.pluginConfig.verifyCommand).toBe('node test.mjs');
    expect(harness.pluginConfig.maxConcurrency).toBe(1);
    expect([...harness.commands.keys()]).toEqual([
      'ft-start',
      'ft-status',
      'ft-board',
      'ft-merge',
      'ft-abort',
    ]);
    expect([...harness.tools.keys()]).toEqual([
      'ft_plan_submit',
      'ft_wait_events',
      'ft_escalate_resolve',
      'ft_task_complete',
      'ft_verdict_submit',
      'ft_read_board',
    ]);
    harness.dispose();
  });

  it('registers tool guard, status projection, and lifecycle hooks', async () => {
    const harness = makeHarness('<unused>');
    expect(harness.guards).toHaveLength(1);
    expect(harness.hooks.turnStopping).toHaveLength(1);
    expect(harness.hooks.agentCreated).toHaveLength(1);
    expect(harness.hooks.dispose).toHaveLength(1);
    await settlePluginTasks();
    expect(harness.projections).toHaveLength(1);

    const guard = harness.guards[0]!;
    const result = guard(toolContext(harness.agent, {}) as never);
    expect(result === undefined || typeof result === 'string').toBe(true);
    expect(harness.guardsCalled).toBe(1);

    const projection = harness.projections[0] as {
      init(header: unknown, inherited: number): { statusLine: string };
      apply(state: { statusLine: string }, event: SessionEvent): { statusLine: string };
    };
    const initial = projection.init({}, 0);
    expect(initial.statusLine).toBe('FlashTeam · idle');
    const unrelated = projection.apply(initial, {
      type: 'command/run',
      data: {},
    } as unknown as SessionEvent);
    expect(unrelated).toBe(initial);

    const target = 'x'.repeat(200);
    const updated = projection.apply(initial, {
      type: 'plugin:dsh-flashteam/status',
      data: { statusLine: target },
    } as unknown as SessionEvent);
    expect(updated.statusLine).toBe(clampStatusLine(target));
    expect(updated.statusLine).toHaveLength(119);

    harness.dispose();
    while (harness.hooks.dispose.length > 0) {
      const listener = harness.hooks.dispose.shift()!;
      listener();
    }
    expect(harness.commands.size).toBe(0);
    expect(harness.tools.size).toBe(0);
    expect(harness.hooks.turnStopping).toHaveLength(0);
    expect(harness.hooks.agentCreated).toHaveLength(0);
    expect(harness.hooks.dispose).toHaveLength(0);
  });

  it('runs the slash command and tool workflows against a real git repo', async () => {
    const repoRoot = await makeRepoRoot();
    await fs.writeFile(path.join(repoRoot, 'test.mjs'), 'console.log("7 passed\\n");\n');
    await runGit(['add', '.'], repoRoot);
    await runGit(['commit', '-qm', 'add smoke test'], repoRoot);
    const harness = makeHarness(repoRoot);
    await settlePluginTasks();
    const agent = harness.agent;

    const start = harness.commands.get('ft-start')!;
    const started = await start.handler(invocation(agent, 'integration smoke test'));
    expect(started.kind).toBe('success');
    expect(expectSuccess(started)).toContain('FlashTeam started for: integration smoke test');
    expect((agent as unknown as { steered: unknown[] }).steered).toHaveLength(1);

    const plan = harness.tools.get('ft_plan_submit')!;
    const submitted = await plan.execute(
      { tasks: [planTask('T-01')], briefs: { 'T-01': 'Create src/index.ts.' } },
      toolContext(agent, {}),
    );
    expect(submitted).toEqual({ value: 'Plan accepted: 1 tasks.' });

    const status = await harness.commands.get('ft-status')!.handler(invocation(agent, ''));
    expect(expectSuccess(status)).toContain('| T-01 |');
    expect(expectSuccess(status)).toContain('IN_PROGRESS');

    const board = await harness.commands.get('ft-board')!.handler(invocation(agent, '5'));
    expect(expectSuccess(board)).toContain('Plan accepted with 1 task briefs');

    const readBoard = await harness.tools.get('ft_read_board')!.execute(
      { cursor: 0, limit: 5 },
      toolContext(agent, {}),
    );
    expect(String((readBoard as { value: string }).value)).toContain('Plan accepted with 1 task briefs');

    const waitEvents = await harness.tools.get('ft_wait_events')!.execute(
      { cursor: 0, timeoutMs: 100 },
      toolContext(agent, {}),
    );
    expect(waitEvents).toEqual({ value: expect.stringContaining('FlashTeam board event(s).') });

    const stateDir = path.join(repoRoot, '.flashteam');
    const ledger = JSON.parse(await fs.readFile(path.join(stateDir, 'tasks.json'), 'utf8')) as {
      tasks: Record<string, { status: string }>;
    };
    expect(ledger.tasks['T-01']?.status).toBe('IN_PROGRESS');

    const stopHook = harness.hooks.turnStopping[0]!;
    await expect(stopHook({ agent, turn: 1, signal: new AbortController().signal })).resolves.toBeUndefined();

    const workerAgent = fakeAgent(repoRoot, 'worker-1');
    const ledgerWithWorker = JSON.parse(await fs.readFile(path.join(stateDir, 'tasks.json'), 'utf8')) as {
      version: number;
      tasks: Record<string, { workerSessionId?: string; status: string }>;
    };
    ledgerWithWorker.version += 1;
    ledgerWithWorker.tasks['T-01']!.workerSessionId = workerAgent.id;
    ledgerWithWorker.tasks['T-01']!.status = 'IN_PROGRESS';
    await fs.writeFile(path.join(stateDir, 'tasks.json'), JSON.stringify(ledgerWithWorker, null, 2));
    harness.scopeRegistry.bind(workerAgent.id, {
      role: 'worker',
      taskId: 'T-01',
      repoRoot,
      worktreePath: path.join(repoRoot, '.flashteam', 'worktrees', 'T-01'),
      writeScopes: ['src/**'],
    });

    const taskComplete = await harness.tools.get('ft_task_complete')!.execute(
      { taskId: 'T-01' },
      toolContext(workerAgent, {}),
    );
    expect(String((taskComplete as { value: string }).value)).toContain('passed the evidence gate');

    const verdictTool = harness.tools.get('ft_verdict_submit')!;
    const receiptFiles = await fs.readdir(path.join(stateDir, 'receipts'));
    const receiptPath = receiptFiles.find((file) => file.includes('T-01')) ?? receiptFiles[0]!;
    const receipt = JSON.parse(await fs.readFile(path.join(stateDir, 'receipts', receiptPath), 'utf8')) as {
      taskId: string;
      round: number;
      wtreeHash: string;
    };
    const verdictArgs = {
      taskId: receipt.taskId,
      round: receipt.round,
      wtreeHash: receipt.wtreeHash,
      decision: 'PASS',
      findings: [],
    };
    harness.scopeRegistry.bind(workerAgent.id, { role: 'verifier', taskId: 'T-01', repoRoot, worktreePath: repoRoot });
    const verdict = await verdictTool.execute(verdictArgs, toolContext(workerAgent, {}));
    expect(String((verdict as { value: string }).value)).toContain('Verdict PASS recorded');

    const currentLedger = JSON.parse(await fs.readFile(path.join(stateDir, 'tasks.json'), 'utf8')) as {
      tasks: Record<string, { status: string }>;
    };
    expect(currentLedger.tasks['T-01']?.status).toBe('DONE');

    await harness.tools.get('ft_escalate_resolve')!.execute(
      { taskId: 'T-01', action: 'abort', guidance: 'validated' },
      toolContext(agent, {}),
    );

    const summary = await harness.commands.get('ft-merge')!.handler(invocation(agent, ''));
    expect(expectSuccess(summary)).toContain('Run /ft-merge ff');

    const merge = await harness.commands.get('ft-merge')!.handler(invocation(agent, 'ff'));
    expect(expectSuccess(merge)).toContain('Fast-forwarded main');

    const aborted = await harness.commands.get('ft-abort')!.handler(invocation(agent, ''));
    expect(expectSuccess(aborted)).toContain('FlashTeam aborted');

    harness.dispose();
    await settlePluginTasks();
  });

  it('installs a real npm script and verifies the configured test command', async () => {
    const repoRoot = await makeRepoRoot();
    await fs.writeFile(path.join(repoRoot, 'test.mjs'), 'console.log("7 passed\\n");\n');
    await fs.writeFile(
      path.join(repoRoot, 'package.json'),
      JSON.stringify({ name: 'flashteam-smoke', private: true, type: 'module', scripts: { test: 'node test.mjs' } }, null, 2),
    );
    await runGit(['add', '.'], repoRoot);
    await runGit(['commit', '-qm', 'add smoke test'], repoRoot);
    const harness = makeHarness(repoRoot);
    await settlePluginTasks();
    const agent = harness.agent;

    await harness.commands.get('ft-start')!.handler(invocation(agent, 'real evidence smoke'));
    await harness.tools.get('ft_plan_submit')!.execute(
      { tasks: [planTask('T-01')], briefs: {} },
      toolContext(agent, {}),
    );
    const stateDir = path.join(repoRoot, '.flashteam');
    const ledgerWithWorker = JSON.parse(await fs.readFile(path.join(stateDir, 'tasks.json'), 'utf8')) as {
      version: number;
      tasks: Record<string, { workerSessionId?: string }>;
    };
    const workerAgent = fakeAgent(repoRoot, 'worker-real');
    ledgerWithWorker.version += 1;
    ledgerWithWorker.tasks['T-01']!.workerSessionId = workerAgent.id;
    await fs.writeFile(path.join(stateDir, 'tasks.json'), JSON.stringify(ledgerWithWorker, null, 2));
    harness.scopeRegistry.bind(workerAgent.id, {
      role: 'worker',
      taskId: 'T-01',
      repoRoot,
      worktreePath: path.join(repoRoot, '.flashteam', 'worktrees', 'T-01'),
      writeScopes: ['src/**'],
    });
    const taskComplete = await harness.tools.get('ft_task_complete')!.execute(
      { taskId: 'T-01' },
      toolContext(workerAgent, {}),
    );
    expect(String((taskComplete as { value: string }).value)).toContain('passed the evidence gate');

    harness.dispose();
    await settlePluginTasks();
  });

  it('can create an isolated manager and dispose it idempotently', async () => {
    const repoRoot = await makeRepoRoot();
    const harness = makeHarness(repoRoot);
    const manager = new FlashTeamRuntimeManager(harness.ctx, {
      model: '',
      verifierModel: '',
      maxConcurrency: 1,
      maxReviewRounds: 3,
      workerStallSec: 10,
      verifyCommand: 'node test.mjs',
      testCountRegex: '(\\d+)\\s+passed',
      autoMerge: false,
    });
    const session = await manager.ensureSession(harness.agent);
    expect(session.repoRoot).toBe(repoRoot);
    await manager.dispose();
    harness.dispose();
    await settlePluginTasks();
  });
});
