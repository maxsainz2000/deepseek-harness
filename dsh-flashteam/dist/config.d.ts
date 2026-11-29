import type { Volatile } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import type { FlashTeamConfig } from './types.js';
export declare const DEFAULT_CONFIG: FlashTeamConfig;
export type FlashTeamVolatileConfig = {
    [Key in keyof FlashTeamConfig]: Volatile<FlashTeamConfig[Key]>;
};
export declare const Config: Schema<Schemastery.ObjectS<NoInfer<{
    model: Schema<string, string, "volatile-defined">;
    verifierModel: Schema<string, string, "volatile-defined">;
    subagentProvider: Schema<string, string, "volatile-defined">;
    maxConcurrency: Schema<number, number, "volatile-defined">;
    maxReviewRounds: Schema<number, number, "volatile-defined">;
    workerStallSec: Schema<number, number, "volatile-defined">;
    verifyCommand: Schema<string, string, "volatile-defined">;
    testCountRegex: Schema<string, string, "volatile-defined">;
    autoMerge: Schema<boolean, boolean, "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    model: Schema<string, string, "volatile-defined">;
    verifierModel: Schema<string, string, "volatile-defined">;
    subagentProvider: Schema<string, string, "volatile-defined">;
    maxConcurrency: Schema<number, number, "volatile-defined">;
    maxReviewRounds: Schema<number, number, "volatile-defined">;
    workerStallSec: Schema<number, number, "volatile-defined">;
    verifyCommand: Schema<string, string, "volatile-defined">;
    testCountRegex: Schema<string, string, "volatile-defined">;
    autoMerge: Schema<boolean, boolean, "volatile-defined">;
}>>, "plain">;
export declare function resolveConfig(raw?: Partial<FlashTeamConfig> | Partial<FlashTeamVolatileConfig>): FlashTeamConfig;
//# sourceMappingURL=config.d.ts.map