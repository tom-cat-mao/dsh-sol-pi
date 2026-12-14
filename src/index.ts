import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { apply as actionFusionApply, type Config as ActionFusionConfig } from "./action-fusion/index.js";
import { apply as observationPackApply, type Config as ObservationPackConfig } from "./observation-pack/index.js";
import { apply as reducerApply, type Config as ReducerConfig } from "./evidence-preserving-reducer/index.js";
import { apply as onlineCompactApply, type Config as OnlineCompactConfig } from "./online-context-compact/index.js";
import { apply as v2HandoffApply, type Config as V2HandoffConfig } from "./v2-handoff/index.js";
import { apply as bashYieldApply, type Config as BashYieldConfig } from "./v2-bash-yield/index.js";
import { defaultAgentDir, loadSolPiConfig, type SolPiConfig } from "./config.js";

export const name = "sol-pi";
export const inject = ["agents", "tools", "fs", "llm", "sessions", "systemPrompt", "shell", "workingDirectory"];

export interface Config {
  actionFusion?: boolean;
  observationPack?: boolean;
  evidencePreservingReducer?: boolean;
  evidencePreservingReducerModel?: string;
  evidencePreservingReducerProvider?: string;
  onlineContextCompact?: boolean;
  v2Handoff?: boolean;
  v2BashYield?: boolean;
  cacheWriteReadRatio?: number;
  projectConfig?: boolean;
}

export const Config: z<Config> = z.object({
  actionFusion: z.boolean(),
  observationPack: z.boolean(),
  evidencePreservingReducer: z.boolean(),
  evidencePreservingReducerModel: z.string(),
  evidencePreservingReducerProvider: z.string(),
  onlineContextCompact: z.boolean(),
  v2Handoff: z.boolean(),
  v2BashYield: z.boolean(),
  cacheWriteReadRatio: z.number(),
  projectConfig: z.boolean().default(false),
});

export function apply(ctx: Context, config: Config = {}): void {
  const projectConfig = config.projectConfig === true;
  const fileConfig = loadSolPiConfig(process.cwd(), defaultAgentDir(), projectConfig);
  const reducerModel = config.evidencePreservingReducerModel ?? fileConfig.evidencePreservingReducerModel;
  const reducerProvider = config.evidencePreservingReducerProvider ?? fileConfig.evidencePreservingReducerProvider;
  const cacheWriteReadRatio = config.cacheWriteReadRatio ?? fileConfig.cacheWriteReadRatio;
  actionFusionApply(ctx, {
    enabled: config.actionFusion ?? fileConfig.actionFusion,
    projectConfig,
  } satisfies ActionFusionConfig);
  observationPackApply(ctx, {
    enabled: config.observationPack ?? fileConfig.observationPack,
    projectConfig,
  } satisfies ObservationPackConfig);
  reducerApply(ctx, {
    enabled: config.evidencePreservingReducer ?? fileConfig.evidencePreservingReducer,
    projectConfig,
    reducerModel,
    reducerProvider,
  } satisfies ReducerConfig);
  onlineCompactApply(ctx, {
    enabled: config.onlineContextCompact ?? fileConfig.onlineContextCompact,
    projectConfig,
    cacheWriteReadRatio,
  } satisfies OnlineCompactConfig);
  v2HandoffApply(ctx, {
    enabled: config.v2Handoff ?? fileConfig.v2Handoff,
    projectConfig,
  } satisfies V2HandoffConfig);
  bashYieldApply(ctx, {
    enabled: config.v2BashYield,
    projectConfig,
  } satisfies BashYieldConfig);
}

export function registerConfiguredFeatures(ctx: Context, config: SolPiConfig): void {
  apply(ctx, {
    actionFusion: config.actionFusion,
    observationPack: config.observationPack,
    evidencePreservingReducer: config.evidencePreservingReducer,
    evidencePreservingReducerModel: config.evidencePreservingReducerModel,
    evidencePreservingReducerProvider: config.evidencePreservingReducerProvider,
    onlineContextCompact: config.onlineContextCompact,
    v2Handoff: config.v2Handoff,
    v2BashYield: config.v2BashYield,
    cacheWriteReadRatio: config.cacheWriteReadRatio,
  });
}

export {
  DEFAULT_CONFIG,
  DEFAULT_CACHE_WRITE_READ_RATIO,
  defaultAgentDir,
  findConfigPath,
  loadSolPiConfig,
  resolveDshHome,
  type SolPiConfig,
} from "./config.js";
export type { Config as ActionFusionConfig } from "./action-fusion/index.js";
export type { Config as ObservationPackConfig } from "./observation-pack/index.js";
export type { Config as ReducerConfig } from "./evidence-preserving-reducer/index.js";
export type { Config as OnlineCompactConfig } from "./online-context-compact/index.js";
export type { Config as V2HandoffConfig } from "./v2-handoff/index.js";
export type { Config as BashYieldConfig } from "./v2-bash-yield/index.js";
