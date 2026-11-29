import picomatch from 'picomatch';
import * as path from 'node:path';
import type { ToolExecution, ToolGuard, ToolGuardDenial } from '@deepseek-ai/dsh-tools';
import { normalizePosixPath } from '../state/dag.js';

export type AgentRoleBinding =
  | { role: 'coordinator'; repoRoot: string; sessionOwnerId?: string }
  | { role: 'worker'; taskId: string; repoRoot: string; worktreePath: string; writeScopes: string[]; sessionOwnerId?: string }
  | { role: 'verifier'; taskId: string; repoRoot: string; worktreePath: string; sessionOwnerId?: string };

export interface GuardEvaluationInput {
  toolName: string;
  args: unknown;
  binding: AgentRoleBinding;
}

export interface GuardEvaluationResult {
  allowed: boolean;
  reason?: string;
  code?: string;
}

const FILE_MUTATING_TOOLS = new Set([
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'apply_patch',
  'str_replace',
  'patch_file',
  'multi_edit',
  'save_file',
  'replace_in_file',
]);

const SHELL_TOOLS = new Set([
  'bash',
  'shell',
  'exec',
  'run_command',
  'execute_command',
  'terminal',
  'powershell',
]);

const SUBAGENT_TOOLS = new Set([
  'subagent',
  'spawn_agent',
  'spawn_subagent',
  'delegate_task',
  'task_spawn',
  'agent_spawn',
  'start_activation',
]);

const COORDINATOR_FORBIDDEN_TOOLS = new Set(['ft_task_complete', 'ft_verdict_submit']);
const WORKER_FORBIDDEN_TOOLS = new Set([
  'ft_plan_submit',
  'ft_wait_events',
  'ft_escalate_resolve',
  'ft_verdict_submit',
]);
const VERIFIER_FORBIDDEN_TOOLS = new Set([
  'ft_plan_submit',
  'ft_wait_events',
  'ft_escalate_resolve',
  'ft_task_complete',
]);

const COORDINATOR_ALLOWED_WRITE_SCOPES = [
  '.flashteam/briefs/**',
  '.flashteam/CONTEXT.md',
  '.flashteam/STATE.md',
  'docs/solutions/**',
];

function allow(): GuardEvaluationResult {
  return { allowed: true };
}

function deny(code: string, reason: string): GuardEvaluationResult {
  return { allowed: false, code, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pushPath(paths: string[], value: unknown): void {
  if (typeof value === 'string' && value.trim().length > 0) paths.push(value.trim());
}

function collectPathFields(value: unknown, fields: readonly string[], paths: string[]): void {
  if (!isRecord(value)) return;
  for (const field of fields) {
    const fieldValue = value[field];
    if (typeof fieldValue === 'string') {
      pushPath(paths, fieldValue);
    } else if (isRecord(fieldValue)) {
      pushPath(paths, fieldValue.path);
      pushPath(paths, fieldValue.file_path);
      pushPath(paths, fieldValue.filePath);
    }
  }
}

function collectPatchPaths(value: string, paths: string[]): void {
  const pattern = /^\*\*\* (?:Update File|Add File|Delete File|Move to):\s*(.+?)\s*$/gm;
  for (const match of value.matchAll(pattern)) pushPath(paths, match[1]);
}

function toVirtualPosixPath(rawPath: string): string {
  const forward = rawPath.replace(/\\/g, '/');
  const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(forward);
  if (driveMatch !== null) {
    return `/__drive_${driveMatch[1]!.toLowerCase()}__/${driveMatch[2]!}`;
  }
  return forward;
}

export function normalizeGuardPath(
  targetPath: string,
  baseDir: string,
): { relativePosixPath: string; escapesBase: boolean } {
  const virtualBase = toVirtualPosixPath(baseDir);
  const virtualTarget = toVirtualPosixPath(targetPath);
  const absoluteBase = path.posix.resolve(virtualBase);
  const absoluteTarget = path.posix.isAbsolute(virtualTarget)
    ? path.posix.normalize(virtualTarget)
    : path.posix.resolve(absoluteBase, virtualTarget);
  const relative = path.posix.relative(absoluteBase, absoluteTarget);
  return {
    relativePosixPath: normalizePosixPath(relative),
    escapesBase: relative.startsWith('..') || path.posix.isAbsolute(relative),
  };
}

export function matchesWriteScopes(
  relativePosixPath: string,
  writeScopes: readonly string[],
): boolean {
  return writeScopes.some((scope) =>
    picomatch(normalizePosixPath(scope), { dot: true })(relativePosixPath));
}

export function extractTargetPaths(args: unknown): string[] {
  const paths: string[] = [];
  if (!isRecord(args)) return paths;

  collectPathFields(args, [
    'path',
    'file_path',
    'filePath',
    'file',
    'target',
    'target_path',
    'destination',
  ], paths);

  const collections = [args.files, args.edits];
  for (const collection of collections) {
    if (Array.isArray(collection)) {
      for (const item of collection) {
        if (typeof item === 'string') {
          pushPath(paths, item);
        } else if (isRecord(item)) {
          pushPath(paths, item.path);
          pushPath(paths, item.file_path);
          pushPath(paths, item.filePath);
        }
      }
    } else if (isRecord(collection)) {
      collectPathFields(collection, ['path', 'file_path', 'filePath'], paths);
    }
  }

  for (const field of ['patch', 'input']) {
    const value = args[field];
    if (typeof value === 'string') collectPatchPaths(value, paths);
  }

  return paths;
}

function hasMutatingShellCommand(command: string): boolean {
  const normalized = command.toLowerCase();
  if (/git\s+(?:commit|push|reset|checkout|merge|rebase)\b/.test(normalized)) return true;
  if (/(?:^|[;&|]\s*|\b)(?:rm|del|mv|move)\s/.test(normalized)) return true;
  if (/>>?/.test(command)) return true;
  if (/(?:^|[;&|]\s*)(?:sed\s+-i|tee\b|cp\b|copy\b|install\b|touch\b|mkdir\b|chmod\b|truncate\b|dd\b)/.test(normalized)) return true;
  if (/python\s+-c|node\s+-e|ruby\s+-e|perl\s+-e|php\s+-r|pwsh\s+-command|powershell\s+-command/.test(normalized)) return true;
  if (/(?:^|[;&|]\s*)(?:curl|wget|iwr|invoke-webrequest)\b/.test(normalized)) return true;
  return normalized.includes('set-content')
    || normalized.includes('out-file')
    || normalized.includes('add-content')
    || normalized.includes('clear-content');
}

const WORKER_READ_ONLY_COMMAND = /^(?:pnpm|npm|yarn|bun|dotnet|pytest|py(?:\s+-m\s+pytest)?|python(?:\s+-m\s+unittest)?|go|cargo|mvn|gradlew?|gradle|vitest|jest|git\s+status)\b/;

function hasShellChaining(command: string): boolean {
  return /[;&|`]|\$\(|<\(|>\(/.test(command);
}

function isSubagentTool(toolName: string): boolean {
  return SUBAGENT_TOOLS.has(toolName) || toolName.includes('subagent');
}

function extractShellCommand(args: unknown): string {
  if (!isRecord(args)) return '';
  for (const field of ['command', 'cmd', 'script']) {
    const value = args[field];
    if (typeof value === 'string') return value;
  }
  const rawArgs = args.args;
  if (typeof rawArgs === 'string') return rawArgs;
  if (Array.isArray(rawArgs)) {
    return rawArgs.filter((item): item is string => typeof item === 'string').join(' ');
  }
  return '';
}

function evaluateFileWrites(
  args: unknown,
  baseDir: string,
  writeScopes: readonly string[],
  escapeCode: string,
  violationCode: string,
): GuardEvaluationResult {
  const targetPaths = extractTargetPaths(args);
  if (targetPaths.length === 0) {
    return deny('SCOPE_PATH_MISSING', 'File-mutating tool did not provide a target path');
  }
  for (const targetPath of targetPaths) {
    const { relativePosixPath, escapesBase } = normalizeGuardPath(targetPath, baseDir);
    if (escapesBase) {
      return deny(escapeCode, `Target path escapes the allowed base directory: ${targetPath}`);
    }
    if (!matchesWriteScopes(relativePosixPath, writeScopes)) {
      return deny(violationCode, `Target path is outside allowed write scopes: ${targetPath}`);
    }
  }
  return allow();
}

export function evaluateScopeGuard(input: GuardEvaluationInput): GuardEvaluationResult {
  const toolName = input.toolName.toLowerCase();
  const { binding, args } = input;

  if (binding.role === 'coordinator') {
    if (COORDINATOR_FORBIDDEN_TOOLS.has(toolName)) {
      return deny('ROLE_TOOL_FORBIDDEN', `Coordinator cannot use ${toolName}`);
    }
    if (isSubagentTool(toolName)) {
      return deny('ROLE_TOOL_FORBIDDEN', `Coordinator cannot spawn subagents via ${toolName}`);
    }
    if (FILE_MUTATING_TOOLS.has(toolName)) {
      return evaluateFileWrites(
        args,
        binding.repoRoot,
        COORDINATOR_ALLOWED_WRITE_SCOPES,
        'COORDINATOR_NO_WRITE',
        'COORDINATOR_NO_WRITE',
      );
    }
    if (SHELL_TOOLS.has(toolName) && hasMutatingShellCommand(extractShellCommand(args))) {
      return deny('COORDINATOR_NO_MUTATING_SHELL', 'Coordinator cannot run mutating shell commands');
    }
    return allow();
  }

  if (binding.role === 'worker') {
    if (isSubagentTool(toolName)) {
      return deny('WORKER_NO_SUBAGENTS', `Workers cannot spawn subagents via ${toolName}`);
    }
    if (WORKER_FORBIDDEN_TOOLS.has(toolName)) {
      return deny('ROLE_TOOL_FORBIDDEN', `Workers cannot use ${toolName}`);
    }
    if (FILE_MUTATING_TOOLS.has(toolName)) {
      return evaluateFileWrites(
        args,
        binding.worktreePath,
        binding.writeScopes,
        'SCOPE_PATH_ESCAPE',
        'SCOPE_VIOLATION',
      );
    }
    if (SHELL_TOOLS.has(toolName)) {
      const command = extractShellCommand(args);
      const forbiddenGitPattern = /\bgit\s+(?:(?:checkout|switch)\s+(?:main|master)\b|worktree\s+(?:remove|prune)\b|push\b|merge\b|branch\s+-[dD]\b|reset\s+--hard\s+origin\b)/i;
      if (forbiddenGitPattern.test(command)) {
        return deny('WORKER_FORBIDDEN_GIT', 'Worker cannot run the requested git command');
      }
      const trimmed = command.trim();
      if (trimmed.length === 0) return allow();
      if (hasShellChaining(trimmed) || hasMutatingShellCommand(trimmed)) {
        return deny('WORKER_MUTATING_SHELL', 'Workers cannot run chained or mutating shell commands');
      }
      if (!WORKER_READ_ONLY_COMMAND.test(trimmed)) {
        return deny('WORKER_SHELL_NOT_ALLOWED', 'Worker shell command is not on the read-only/test allowlist');
      }
    }
    return allow();
  }

  if (isSubagentTool(toolName)) {
    return deny('VERIFIER_NO_SUBAGENTS', `Verifiers cannot spawn subagents via ${toolName}`);
  }
  if (FILE_MUTATING_TOOLS.has(toolName)) {
    return deny('VERIFIER_READ_ONLY', `Verifiers cannot use file-mutating tool ${toolName}`);
  }
  if (VERIFIER_FORBIDDEN_TOOLS.has(toolName)) {
    return deny('ROLE_TOOL_FORBIDDEN', `Verifiers cannot use ${toolName}`);
  }
  if (SHELL_TOOLS.has(toolName) && hasMutatingShellCommand(extractShellCommand(args))) {
    return deny('VERIFIER_NO_MUTATING_SHELL', 'Verifiers cannot run mutating shell commands');
  }
  return allow();
}

export class ScopeRegistry {
  private readonly bindings = new Map<string, AgentRoleBinding>();
  private readonly sessionOwners = new Map<string, string>();

  bind(sessionId: string, binding: AgentRoleBinding): void {
    this.bindings.set(sessionId, binding);
  }

  bindSessionOwner(childSessionId: string, ownerSessionId: string): void {
    this.sessionOwners.set(childSessionId, ownerSessionId);
    const binding = this.bindings.get(childSessionId);
    if (binding !== undefined) this.bindings.set(childSessionId, { ...binding, sessionOwnerId: ownerSessionId });
  }

  getSessionOwner(sessionId: string): string | undefined {
    return this.sessionOwners.get(sessionId);
  }

  getOwnerBinding(sessionId: string): AgentRoleBinding | undefined {
    const ownerId = this.sessionOwners.get(sessionId);
    return ownerId === undefined ? undefined : this.bindings.get(ownerId);
  }

  getAgentRole(sessionId: string): AgentRoleBinding | undefined {
    return this.bindings.get(sessionId) ?? this.getOwnerBinding(sessionId);
  }

  unbind(sessionId: string): void {
    this.bindings.delete(sessionId);
    this.sessionOwners.delete(sessionId);
  }

  get(sessionId: string): AgentRoleBinding | undefined {
    return this.bindings.get(sessionId);
  }

  list(): Array<[string, AgentRoleBinding]> {
    return [...this.bindings.entries()];
  }

  createToolGuard(): ToolGuard {
    return (execution: Readonly<ToolExecution>): string | ToolGuardDenial | undefined => {
      const sessionId = execution.agent?.id;
      if (sessionId === undefined) return undefined;
      const binding = this.bindings.get(sessionId);
      if (binding === undefined) return undefined;
      const result = evaluateScopeGuard({
        toolName: execution.name,
        args: execution.arguments,
        binding,
      });
      if (result.allowed) return undefined;
      return {
        reason: result.reason ?? 'Blocked by FlashTeam scope guard',
        info: { name: 'ScopeGuardError', code: result.code ?? 'SCOPE_GUARD_DENIED' },
      };
    };
  }
}
