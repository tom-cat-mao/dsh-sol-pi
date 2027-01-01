import type { Context, Volatile } from "@deepseek-ai/cordis";
import { createUserMessage, type Message, type UserMessage } from "@deepseek-ai/dsh-llm";
import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import { defineTool, ToolArgsError, ToolContextUnavailableError } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_CACHE_WRITE_READ_RATIO } from "../config.js";
import { configValue, type ConfigSlot } from "../volatile.js";
import { onlineCompactRoot } from "../runtime-paths.js";
import {
  DEFAULT_COMPACTION_ECONOMICS,
  decideCompaction,
  estimateRemainingRequests,
  type CompactionDecision,
  type CompactionEconomics,
  type CompactionReason,
  type RequestHorizonEstimate,
} from "./economics.js";
import { analyzePlanTransition, formatPlanSnapshot, parsePlanSteps, PLAN_STATUSES, type PlanStatus, type PlanStep } from "./plan.js";
import {
  estimateMessageTokens,
  estimateProjectedCompactionTokens,
  projectedEntryTokens,
  type ProjectedEntry,
} from "./projection.js";
import {
  initialOnlineState,
  ONLINE_STATE_ENTRY,
  parseOnlineState,
  recordBoundary,
  recordCompaction,
  recordCompletedPlanHandoff,
  recordCorrection,
  recordProviderRequest,
  restoreOnlineState,
  type OnlineState,
  type ProgressSummary,
} from "./state.js";
import { getService } from "../action-fusion/sandbox.js";

export const name = "sol-pi-online-context-compact";
export const inject = ["tools"];

export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
export const DEFAULT_NATIVE_SUMMARY_TOKEN_ESTIMATE = 1_000;
export const BOUNDARY_COMPACTION_INSTRUCTIONS =
  "Preserve completed work, verification results, important decisions, and remaining work.";
export const POST_COMPACTION_PLAN_REMINDER =
  "Online context compaction finished. The parent task is still active. " +
  "Continue the remaining work from the current plan. Preserve existing step IDs when updating progress.";
export const SKIPPED_COMPACTION_REMINDER =
  "Online context compaction was skipped. The existing context is still available. " +
  "Continue the remaining work from the current plan.";
export const COMPACTION_FAILED_RESUME_REMINDER =
  "Online context compaction did not complete. The parent task is still active. " +
  "Continue the remaining work from the current plan.";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "sol-pi-online-context-compact": { kind: "sol-pi-online-context-compact" };
  }
}

export interface Config {
  cacheWriteReadRatio: number;
  keepRecentTokens: number;
}

export interface PluginConfig {
  cacheWriteReadRatio: Volatile<Config["cacheWriteReadRatio"]>;
  keepRecentTokens: Volatile<Config["keepRecentTokens"]>;
}

export const Config: z<Partial<Config>, PluginConfig> = z.object({
  cacheWriteReadRatio: z.number().min(0).max(1000).default(DEFAULT_CACHE_WRITE_READ_RATIO)
    .description("Cache write-to-read cost ratio used when pricing compaction economics.")
    .volatile(),
  keepRecentTokens: z.number().step(1).min(1).max(100_000_000).default(DEFAULT_KEEP_RECENT_TOKENS)
    .description("Estimated recent tokens kept outside the superseded archive range.")
    .volatile(),
});

interface Logger {
  warn(message: string): void;
}

function logger(ctx: Context): Logger | undefined {
  return (ctx as unknown as { logger?: Logger }).logger;
}

export function resolveKeepRecentTokens(value: number | undefined): number {
  const resolved = value ?? DEFAULT_KEEP_RECENT_TOKENS;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new Error("Online Context Compact keepRecentTokens must be a positive safe integer");
  }
  return resolved;
}

function resolveCacheWriteReadRatio(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Online Context Compact cacheWriteReadRatio must be finite and non-negative");
  }
  return value;
}

interface TokenMeterService {
  measure?(session: Session): { totalTokens?: number };
  contextPressure?(session: Session): { pressureTokens?: number; contextWindow?: number };
}

interface CompactionService {
  compactIfNeeded(
    agent: { session: Session; options: { provider?: string; model?: string } },
    trigger: "pressure" | "context-overflow",
    signal: AbortSignal,
  ): Promise<unknown | null>;
}

interface LlmResolutionService {
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{ context?: { contextWindow?: number } }>;
}

function messageFromEvent(event: SessionEvent): Message | null {
  switch (event.type) {
    case "user/message":
      return event.data;
    case "system/message":
    case "developer/message":
    case "assistant/message":
      return event.data.message.content.length === 0 ? null : event.data.message;
    case "tool/result":
      return event.data.message;
    default:
      return null;
  }
}

function projectedEntries(session: Session, events: readonly SessionEvent[]): ProjectedEntry[] {
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  const entries: ProjectedEntry[] = [];
  for (const seq of session.surface.nodes) {
    const event = bySeq.get(seq);
    if (event === undefined) continue;
    const message = event.type === "tool/result" || event.type === "user/message"
      ? messageFromEvent(event)
      : event.type === "system/message" || event.type === "developer/message" || event.type === "assistant/message"
        ? messageFromEvent(event)
        : null;
    if (message === null) continue;
    entries.push({ id: String(seq), messages: [message] });
  }
  return entries;
}

function stateFilePath(sessionId: string): string {
  return join(onlineCompactRoot(sessionId), "state.json");
}

async function loadStateFile(sessionId: string): Promise<OnlineState> {
  try {
    const raw = await readFile(stateFilePath(sessionId), "utf8");
    const parsed = parseOnlineState(JSON.parse(raw) as unknown);
    if (parsed !== undefined) return parsed;
  } catch {
    // no state file yet
  }
  return initialOnlineState();
}

async function saveStateFile(sessionId: string, state: OnlineState): Promise<void> {
  const path = stateFilePath(sessionId);
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

function boundarySucceeded(session: Session, toolCallId: string): boolean {
  for (const event of session.snapshotEvents()) {
    if (event.type === "tool/result" && event.data.message.toolCallId === toolCallId) {
      return event.data.message.isError !== true;
    }
  }
  return false;
}

async function resolveContextWindow(
  ctx: Context,
  session: Session,
  provider: string | undefined,
  model: string | undefined,
  signal: AbortSignal,
): Promise<number | null> {
  const meter = getService<TokenMeterService>(ctx, "tokenMeter");
  const pressureWindow = meter?.contextPressure?.(session)?.contextWindow;
  if (typeof pressureWindow === "number" && Number.isSafeInteger(pressureWindow) && pressureWindow > 0) {
    return pressureWindow;
  }
  const recorded = session.requestContext()?.contextWindow;
  if (typeof recorded === "number" && Number.isSafeInteger(recorded) && recorded > 0) return recorded;
  if (provider !== undefined && model !== undefined) {
    const llm = getService<LlmResolutionService>(ctx, "llm");
    try {
      const info = await llm?.resolveModelInfo?.(provider, model, signal);
      const window = info?.context?.contextWindow;
      if (typeof window === "number" && Number.isSafeInteger(window) && window > 0) return window;
    } catch {
      // fall through
    }
  }
  return null;
}

function estimateContextTokens(ctx: Context, session: Session): number {
  const meter = getService<TokenMeterService>(ctx, "tokenMeter");
  const measured = meter?.measure?.(session)?.totalTokens;
  if (typeof measured === "number" && Number.isSafeInteger(measured) && measured > 0) return measured;
  let total = 0;
  try {
    for (const message of session.deriveMessages()) total += estimateMessageTokens(message);
  } catch {
    // fallback below
  }
  return total;
}

export function apply(ctx: Context, config: Partial<Config> | PluginConfig = {}): void {
  const keepRecentTokens = (): number => resolveKeepRecentTokens(
    configValue(config.keepRecentTokens as ConfigSlot<number>, DEFAULT_KEEP_RECENT_TOKENS),
  );
  const cacheWriteReadRatio = (): number | null => resolveCacheWriteReadRatio(
    configValue(config.cacheWriteReadRatio as ConfigSlot<number>, DEFAULT_CACHE_WRITE_READ_RATIO),
  );
  const states = new Map<string, OnlineState>();
  const pendingBoundaries = new Map<string, { toolCallId: string }>();
  const loading = new Map<string, Promise<OnlineState>>();

  const ensureState = async (sessionId: string): Promise<OnlineState> => {
    const existing = states.get(sessionId);
    if (existing !== undefined) return existing;
    let promise = loading.get(sessionId);
    if (promise === undefined) {
      promise = loadStateFile(sessionId).then((state) => {
        states.set(sessionId, state);
        loading.delete(sessionId);
        return state;
      });
      loading.set(sessionId, promise);
    }
    return promise;
  };
  const save = async (sessionId: string, state: OnlineState): Promise<void> => {
    states.set(sessionId, state);
    try {
      await saveStateFile(sessionId, state);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      (logger(ctx) ?? console).warn(`[sol-pi-online-context-compact] state save failed: ${reason}`);
    }
  };

  const planStepSchema = {
    type: "object" as const,
    additionalProperties: false,
    properties: {
      id: { type: "string" as const, required: true as const, description: "Stable step id." },
      goal: { type: "string" as const, required: true as const, description: "What the step achieves." },
      status: { type: "string" as const, required: true as const, enum: [...PLAN_STATUSES], description: "pending | in_progress | completed" },
    },
  };
  const progressSchema = {
    type: "object" as const,
    additionalProperties: false,
    properties: {
      files_changed: { type: "array" as const, required: true as const, items: { type: "string" as const } },
      verification: { type: "array" as const, required: true as const, items: { type: "string" as const } },
      decisions: { type: "array" as const, required: true as const, items: { type: "string" as const } },
    },
  };

  ctx.tools.register(defineTool({
    name: "update_plan",
    host: "independent",
    description:
      "Replace the complete working plan. Completing a previously registered unfinished step becomes a safe point where SoL-Pi may compact context if doing so is economical. Newly introduced completed steps are recorded as history.",
    parameters: {
      steps: { type: "array", required: true, items: planStepSchema, description: "Complete plan, at least one step." },
      progress: { ...progressSchema, description: "Optional concise progress evidence when completing a step." },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          text: { type: "string", required: true },
          boundary: { type: "boolean", required: true },
          completed_step_ids: { type: "array", required: true, items: { type: "string" } },
          progress_recorded: { type: "boolean", required: true },
          task_status: { type: "string", required: true, const: "active" },
          plan: { type: "array", required: true, items: planStepSchema },
        },
      },
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    async execute(params, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError("update_plan requires an active agent session");
      if (exec.signal.aborted) throw new Error("Plan update was aborted");
      const steps = parsePlanSteps(params.steps);
      if (!steps || steps.length === 0) throw new ToolArgsError(["Plan must contain at least one valid step"]);
      const sessionId = exec.agent.session.id;
      let state = await ensureState(sessionId);
      const transition = analyzePlanTransition(state.plan, steps);
      const completedIds = transition.completedSteps.map((step) => step.id);
      const progress = params.progress === undefined ? undefined : {
        files_changed: [...(params.progress as { files_changed: string[] }).files_changed],
        verification: [...(params.progress as { verification: string[] }).verification],
        decisions: [...(params.progress as { decisions: string[] }).decisions],
      };
      let progressRecorded = false;
      if (completedIds.length > 0) {
        const completedStep = steps.find((step) => step.id === completedIds[0]);
        const summary: ProgressSummary | undefined = completedStep && progress
          ? {
              stepId: completedStep.id,
              goal: completedStep.goal,
              filesChanged: progress.files_changed,
              verification: progress.verification,
              decisions: progress.decisions,
              nextWork: steps.filter((step) => step.status !== "completed").map((step) => step.goal),
            }
          : undefined;
        progressRecorded = summary !== undefined;
        state = recordBoundary(state, steps, summary);
        pendingBoundaries.set(sessionId, { toolCallId: exec.callId });
      } else {
        state = { ...state, plan: [...steps] };
      }
      await save(sessionId, state);
      const text = [formatPlanSnapshot(steps), ...transition.advice].join("\n");
      return {
        text,
        boundary: completedIds.length > 0,
        completed_step_ids: completedIds,
        progress_recorded: progressRecorded,
        task_status: "active" as const,
        plan: [...steps],
      };
    },
  }));

  ctx.on("agent/pre-step", async (payload, next) => {
    if (payload.signal.aborted) return next();
    const decision = await next();
    if (decision.kind === "reject") return decision;
    const session = payload.agent.session;
    const sessionId = session.id;
    const keepRecentTokensNow = keepRecentTokens();
    const cacheWriteReadRatioNow = cacheWriteReadRatio();
    let state = await ensureState(sessionId);
    const contextTokens = estimateContextTokens(ctx, session);
    let reminder: UserMessage | undefined;

    const boundary = pendingBoundaries.get(sessionId);
    if (boundary !== undefined) {
      pendingBoundaries.delete(sessionId);
      if (boundarySucceeded(session, boundary.toolCallId)) {
        const events = session.snapshotEvents();
        const entries = projectedEntries(session, events);
        let visible: Message[] = [];
        try {
          visible = session.deriveMessages();
        } catch {
          visible = entries.flatMap((entry) => entry.messages);
        }
        const writeTokens = contextTokens > 0
          ? contextTokens
          : visible.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
        const archiveTokens = estimateProjectedCompactionTokens(entries, keepRecentTokensNow, visible);
        const window = await resolveContextWindow(
          ctx,
          session,
          payload.modelSelection?.provider,
          payload.modelSelection?.model,
          payload.signal,
        );
        const priced: CompactionDecision = decideCompaction({
          writeTokens,
          archiveTokens,
          memoTokens: DEFAULT_NATIVE_SUMMARY_TOKEN_ESTIMATE,
          contextTokens: writeTokens,
          completedBoundaryRequestCounts: state.completedBoundaryRequestCounts,
          remainingBoundaries: state.plan.filter((step) => step.status !== "completed").length,
          averageContextTokenIncrement:
            state.positiveContextDeltaCount === 0
              ? null
              : state.positiveContextDeltaTotal / state.positiveContextDeltaCount,
          contextWindowTokens: window,
          priorCompactionCount: state.nativeCompactionCount,
          requestsSinceLastCompaction:
            state.lastCompactionRequestCount === null
              ? null
              : state.requestCount - state.lastCompactionRequestCount,
          carriedDebtTokens: state.cacheDebtTokens,
          cacheDebtRepaymentTokens: state.cacheDebtRepaymentTokens,
          cacheWriteReadRatio: cacheWriteReadRatioNow,
          economics: DEFAULT_COMPACTION_ECONOMICS,
        });
        if (priced.compact && archiveTokens > 0) {
          const presets = getService<{ serviceFor?(agent: unknown, name: string): unknown }>(ctx, "agentPresets");
          const compaction = (presets?.serviceFor?.(payload.agent, "compaction") as CompactionService | undefined)
            ?? getService<CompactionService>(ctx, "compaction");
          if (compaction !== undefined) {
            try {
              const result = await compaction.compactIfNeeded(
                {
                  session,
                  options: {
                    ...(payload.modelSelection?.provider === undefined ? {} : { provider: payload.modelSelection.provider }),
                    ...(payload.modelSelection?.model === undefined ? {} : { model: payload.modelSelection.model }),
                  },
                },
                "pressure",
                payload.signal,
              );
              if (result != null) {
                const debt = {
                  debtTokens: priced.postCompactionTokens * (priced.incrementalCacheCostRatio ?? 0),
                  repaymentTokens: Math.max(0, priced.archiveTokens - priced.memoTokens),
                };
                state = recordCompaction(state, debt);
                await save(sessionId, state);
                reminder = createUserMessage({
                  content: [{ type: "text", text: POST_COMPACTION_PLAN_REMINDER }],
                  source: { kind: "sol-pi-online-context-compact" },
                });
              }
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error);
              (logger(ctx) ?? console).warn(`[sol-pi-online-context-compact] compaction failed: ${reason}`);
            }
          }
        }
      }
    }

    state = recordProviderRequest(state, contextTokens);
    await save(sessionId, state);
    if (reminder !== undefined) {
      return { ...decision, messages: [...decision.messages, reminder] };
    }
    return decision;
  });
}

export {
  DEFAULT_COMPACTION_ECONOMICS,
  decideCompaction,
  estimateRemainingRequests,
  type CompactionDecision,
  type CompactionEconomics,
  type CompactionReason,
  type RequestHorizonEstimate,
} from "./economics.js";
export {
  analyzePlanTransition,
  formatPlanSnapshot,
  parsePlanSteps,
  PLAN_STATUSES,
  type PlanStatus,
  type PlanStep,
} from "./plan.js";
export {
  initialOnlineState,
  ONLINE_STATE_ENTRY,
  parseOnlineState,
  recordBoundary,
  recordCompaction,
  recordCompletedPlanHandoff,
  recordCorrection,
  recordProviderRequest,
  restoreOnlineState,
  type OnlineState,
  type ProgressSummary,
} from "./state.js";
export {
  estimateMessageTokens,
  estimateProjectedCompactionTokens,
  projectedEntryTokens,
  type ProjectedEntry,
} from "./projection.js";
