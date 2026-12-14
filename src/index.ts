import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { apply as actionFusionApply } from "./action-fusion/index.js";
import { apply as observationPackApply } from "./observation-pack/index.js";
import { apply as reducerApply } from "./evidence-preserving-reducer/index.js";
import { apply as onlineCompactApply } from "./online-context-compact/index.js";
import { apply as v2HandoffApply } from "./v2-handoff/index.js";
import { apply as bashYieldApply } from "./v2-bash-yield/index.js";
import type { SolPiConfig } from "./config.js";

export const name = "sol-pi";
export const inject: string[] = [];

export type Config = Record<string, never>;

export const Config = z.object({});

/**
 * Bare package host row. Mechanism activation is owned by the six `dsh-sol-pi/*`
 * Loader rows and their native row switches; this row only anchors the package
 * so the browser half can attach to `dsh-sol-pi` via dsh-client-modules.
 */
export function apply(_ctx: Context, _config: Config = {}): void {}

/**
 * Legacy programmatic composition helper for a parsed SoL-Pi JSON config.
 * Loader bundle rows ignore SoL-Pi JSON feature flags; mount the six subpath
 * rows and use their row `disabled` switches instead.
 */
export function registerConfiguredFeatures(ctx: Context, config: SolPiConfig): void {
  if (config.actionFusion) actionFusionApply(ctx, {});
  if (config.observationPack) observationPackApply(ctx, {});
  if (config.evidencePreservingReducer) {
    reducerApply(ctx, {
      reducerModel: config.evidencePreservingReducerModel,
      reducerProvider: config.evidencePreservingReducerProvider,
    });
  }
  if (config.onlineContextCompact) {
    onlineCompactApply(ctx, { cacheWriteReadRatio: config.cacheWriteReadRatio });
  }
  if (config.v2Handoff) v2HandoffApply(ctx, {});
  if (config.v2BashYield) bashYieldApply(ctx, {});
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
