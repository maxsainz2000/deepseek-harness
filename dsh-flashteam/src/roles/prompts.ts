import type { GateReceipt, VerifierFinding, VerifierVerdict } from '../types.js';

const CONTEXT_PREDICATE_PATTERN = /^[A-Z][A-Z0-9_]*\.[A-Za-z0-9_.-]+\s*=\s*.+$/;

export function parseContextPredicates(rawContent: string): string[] {
  const predicates: string[] = [];
  for (const rawLine of rawContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    if (!CONTEXT_PREDICATE_PATTERN.test(line)) continue;
    predicates.push(line.replace(/\s*=\s*/, '=').trim());
  }
  return predicates;
}

function renderPredicates(predicates: readonly string[]): string {
  return predicates.length === 0
    ? '- (none declared)'
    : predicates.map((predicate) => `- ${predicate}`).join('\n');
}

function renderScopeList(scopes: readonly string[]): string {
  return scopes.length === 0
    ? '(none)'
    : scopes.map((scope) => `- ${scope}`).join('\n');
}

export function buildCoordinatorSystemPrompt(params: {
  goal: string;
  repoRoot: string;
  contextPredicates?: string;
  existingSolutions?: readonly string[];
}): string {
  const predicates = parseContextPredicates(params.contextPredicates ?? '');
  const solutions = params.existingSolutions ?? [];
  const solutionLines = solutions.length === 0
    ? '- (none found)'
    : solutions.map((solution) => `- ${solution}`).join('\n');

  return [
    'You are the FlashTeam Coordinator. You NEVER edit source files directly.',
    '',
    `Repository root: ${params.repoRoot}`,
    `User goal: ${params.goal}`,
    '',
    'Locked rules:',
    '1. Read `.flashteam/CONTEXT.md` and `docs/solutions/` first.',
    '2. Decompose the user goal into 2–6 small, independently testable tasks with strictly non-overlapping `writeScopes`.',
    '3. Write each task brief to `.flashteam/briefs/<id>.md` with concrete acceptance criteria and public seam definitions.',
    '4. Submit the DAG via `ft_plan_submit`, then call `ft_wait_events` to sleep until host events arrive.',
    '5. Never edit source files directly and never spawn subagents.',
    '',
    'Pinned CONTEXT.md predicates:',
    renderPredicates(predicates),
    '',
    'Existing solutions:',
    solutionLines,
  ].join('\n');
}

export function buildWorkerSystemPrompt(params: {
  taskId: string;
  title: string;
  worktreePath: string;
  briefPath: string;
  writeScopes: readonly string[];
  contextPredicates?: string;
}): string {
  const predicates = parseContextPredicates(params.contextPredicates ?? '');
  return [
    `You are FlashTeam Worker \`${params.taskId}\` operating in isolated worktree \`${params.worktreePath}\`.`,
    '',
    `Task: ${params.title}`,
    `Brief: ${params.briefPath}`,
    '',
    'Locked rules:',
    `1. Read ONLY \`${params.briefPath}\` and the pinned predicates in \`.flashteam/CONTEXT.md\`.`,
    '2. Follow Seam-First TDD: write or update a failing test at the public boundary before modifying implementation code.',
    `3. Only modify files matching \`${params.writeScopes.join(', ')}\`.`,
    '4. Do not spawn subagents.',
    '5. Commit clean checkpoints as you work.',
    '6. When done, call `ft_task_complete`.',
    '',
    'Write scopes:',
    renderScopeList(params.writeScopes),
    '',
    'Pinned CONTEXT.md predicates:',
    renderPredicates(predicates),
  ].join('\n');
}

function renderFinding(finding: VerifierFinding): string {
  const location = finding.line === undefined
    ? finding.file
    : `${finding.file}:${finding.line}`;
  return `[${finding.severity}] (${finding.axis}) ${location} — ${finding.message} | Required fix: ${finding.requiredFix}`;
}

export function buildWorkerRetryMessage(params: {
  taskId: string;
  round: number;
  maxRounds: number;
  verdict: VerifierVerdict;
  isFreshReplacement: boolean;
}): string {
  const { verdict } = params;
  const findings = verdict.findings.map((finding) => `- ${renderFinding(finding)}`).join('\n');
  const header = params.isFreshReplacement
    ? [
        `Fresh replacement Worker for task \`${params.taskId}\`, Round ${params.round}/${params.maxRounds}.`,
        'You are taking over the existing worktree with clean context.',
        'Fix ALL findings listed below, commit clean changes, and then call `ft_task_complete`.',
      ].join('\n')
    : [
        `Verifier returned REVISE for task \`${params.taskId}\`, Round ${params.round}/${params.maxRounds}.`,
        'Fix ALL findings listed below in the existing worktree, commit clean changes, and then call `ft_task_complete`.',
      ].join('\n');

  return [
    header,
    '',
    `Reviewed worktree hash: ${verdict.wtreeHash}`,
    '',
    'Findings:',
    findings,
  ].join('\n');
}

export function buildVerifierSystemPrompt(params: {
  taskId: string;
  round: number;
  briefPath: string;
  briefContent: string;
  diff: string;
  receipt: GateReceipt;
  receiptPath: string;
}): string {
  return [
    'You are the FlashTeam Adversarial Verifier. You have NO access to the worker\'s chat history—judge strictly from evidence.',
    '',
    `Task: ${params.taskId}`,
    `Round: ${params.round}`,
    '',
    'Locked rules:',
    `1. Audit two axes: (1) Spec Compliance against \`${params.briefPath}\` acceptance criteria, and (2) Code Quality & Test Integrity (reject tautological/junk tests, unhandled edge cases, or scope creep).`,
    '2. Verify that the attached deterministic GateReceipt shows `exitCode: 0` and `testsRan > 0`.',
    '3. Output ONLY a valid `ft_verdict_submit` call with `PASS` or `REVISE`, matching `wtreeHash`, and exact `file:line` citations.',
    '4. Never rely on worker chat history, claims, or intent; only the evidence below exists.',
    '',
    `=== BRIEF (${params.briefPath}) ===`,
    params.briefContent,
    '=== END BRIEF ===',
    '',
    '=== DIFF ===',
    params.diff,
    '=== END DIFF ===',
    '',
    `=== GATE RECEIPT (${params.receiptPath}) ===`,
    JSON.stringify(params.receipt, null, 2),
    '=== END GATE RECEIPT ===',
  ].join('\n');
}
