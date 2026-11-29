import type { Volatile } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import type { FlashTeamConfig } from './types.js';

export const DEFAULT_CONFIG: FlashTeamConfig = {
  model: '',
  verifierModel: '',
  subagentProvider: 'spawn',
  maxConcurrency: 3,
  maxReviewRounds: 3,
  workerStallSec: 180,
  verifyCommand: '',
  testCountRegex: '(\\d+)\\s+passed',
  autoMerge: true,
};

export type FlashTeamVolatileConfig = {
  [Key in keyof FlashTeamConfig]: Volatile<FlashTeamConfig[Key]>;
};

export const Config = Schema.object({
  model: Schema.string().default(DEFAULT_CONFIG.model).description('Model ID for Coordinator, Workers, and Verifier (empty inherits active session model).').volatile(),
  verifierModel: Schema.string().default(DEFAULT_CONFIG.verifierModel).description('Optional Verifier model override (empty reuses model).').volatile(),
  subagentProvider: Schema.string().default(DEFAULT_CONFIG.subagentProvider).description('Registered DSH subagent provider used for workers and verifiers.').volatile(),
  maxConcurrency: Schema.natural().min(1).max(4).default(DEFAULT_CONFIG.maxConcurrency).description('Maximum concurrent workers (1-4).').volatile(),
  maxReviewRounds: Schema.natural().min(1).max(3).default(DEFAULT_CONFIG.maxReviewRounds).description('Maximum verifier review rounds before NEEDS_HUMAN (1-3).').volatile(),
  workerStallSec: Schema.natural().min(10).default(DEFAULT_CONFIG.workerStallSec).description('Deterministic stall timeout in seconds (0 LLM cost).').volatile(),
  verifyCommand: Schema.string().default(DEFAULT_CONFIG.verifyCommand).description('Verification command (empty auto-detects dotnet/pnpm/pytest).').volatile(),
  testCountRegex: Schema.string().default(DEFAULT_CONFIG.testCountRegex).description('Regex with capture group 1 for passed test count (enforces ZERO-RUN rejection).').volatile(),
  autoMerge: Schema.boolean().default(DEFAULT_CONFIG.autoMerge).description('Squash-merge verified tasks into flashteam/integration automatically.').volatile(),
});

type ConfigInputValue<Value> = Value | Volatile<Value> | undefined;

function isVolatileValue<Value>(value: ConfigInputValue<Value>): value is Volatile<Value> {
  if (typeof value !== 'object' || value === null) return false;
  return typeof (value as Volatile<Value>).get === 'function';
}

function unwrap<Value>(value: ConfigInputValue<Value>, fallback: Value): Value {
  if (value === undefined || value === null) return fallback;
  return isVolatileValue(value) ? value.get() as Value : value as Value;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function resolveConfig(raw?: Partial<FlashTeamConfig> | Partial<FlashTeamVolatileConfig>): FlashTeamConfig {
  const source = raw ?? {};
  const model = unwrap(source.model, DEFAULT_CONFIG.model);
  const verifierModel = unwrap(source.verifierModel, DEFAULT_CONFIG.verifierModel);

  return {
    model,
    verifierModel: verifierModel || model,
    subagentProvider: unwrap(source.subagentProvider, DEFAULT_CONFIG.subagentProvider),
    maxConcurrency: clamp(unwrap(source.maxConcurrency, DEFAULT_CONFIG.maxConcurrency), 1, 4),
    maxReviewRounds: clamp(unwrap(source.maxReviewRounds, DEFAULT_CONFIG.maxReviewRounds), 1, 3),
    workerStallSec: unwrap(source.workerStallSec, DEFAULT_CONFIG.workerStallSec),
    verifyCommand: unwrap(source.verifyCommand, DEFAULT_CONFIG.verifyCommand),
    testCountRegex: unwrap(source.testCountRegex, DEFAULT_CONFIG.testCountRegex),
    autoMerge: unwrap(source.autoMerge, DEFAULT_CONFIG.autoMerge),
  };
}
