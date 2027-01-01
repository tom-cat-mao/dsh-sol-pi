/*
 * SoL-Pi v2 strong→cheap hand-off controller for DeepSeek Harness (dsh 0.3.0-rc.2).
 * Opt-in Cordis plugin: judge-driven hand-off/return, hand-back notes as durable
 * surface replacements, measured-work signals, savings accounting and priced
 * compaction using the ported pure SoL-Pi v2 policy.
 */
import type { Context, Volatile } from "@deepseek-ai/cordis";
import { createUserMessage, type Message } from "@deepseek-ai/dsh-llm";
import { KNOWN_SESSION_EVENT_TYPES, type Session, type SessionEvent } from "@deepseek-ai/dsh-session";
import { randomUUID } from "node:crypto";
import z from "@deepseek-ai/schemastery";
import { defaultAgentDir, loadSolPiConfig } from "../config.js";
import { configValue, type ConfigSlot } from "../volatile.js";
import { createController, type Controller, type ControllerCtx, type JobsPort, type PiHost } from "./controller.js";
import {
  DshModelRegistry,
  V2_EVENT,
  V2_RETRY_EVENT,
  piEntriesFromSession,
  piEventContext,
  piSurfaceView,
  piTurnEndEvent,
  surfaceEvents,
  type LlmCatalogLike,
} from "./dsh-adapter.js";
import {
  CHEAP_NOTE,
  MEASURED_CHEAP_NOTE,
  NO_NOTE,
  NOTE_HEAD,
} from "./instructions.js";
import { handoffsOf, sameModel } from "./session.js";
import type { ModelRecord } from "./summarizer.js";
import { BASH_YIELD_SERVICE, type BashYieldService } from "../v2-bash-yield/index.js";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "sol-pi-v2-handoff": { kind: "sol-pi-v2-handoff"; form?: "notice"; summary?: string };
    "sol-pi-v2-compaction": { kind: "sol-pi-v2-compaction" };
  }
}

declare module "@deepseek-ai/dsh-session/types" {
  interface SessionEventMap {
    "sol-pi/v2": Record<string, unknown>;
    "sol-pi/v2-retry": Record<string, unknown>;
  }
}

export const name = "sol-pi-v2-handoff";
export const inject = ["llm"];

export interface Config {
  handoffModel: string;
  judgeModel: string;
  summaryModel: string;
  pricedCompaction: boolean;
}

export interface PluginConfig {
  handoffModel: Volatile<Config["handoffModel"]>;
  judgeModel: Volatile<Config["judgeModel"]>;
  summaryModel: Volatile<Config["summaryModel"]>;
  pricedCompaction: Volatile<Config["pricedCompaction"]>;
}

export const Config: z<Partial<Config>, PluginConfig> = z.object({
  handoffModel: z.string().max(256).default("")
    .description("Optional provider/model-id override for the cheap hand-off model; empty uses SOLPI_HANDOFF_MODEL or measured pairs.")
    .volatile(),
  judgeModel: z.string().max(256).default("")
    .description("Optional provider/model-id override for the judge model; empty uses SOLPI_JUDGE_MODEL or the cheapest available model.")
    .volatile(),
  summaryModel: z.string().max(256).default("")
    .description("Optional provider/model-id override for the compaction summary model; empty uses SOLPI_SUMMARY_MODEL or the cheapest available model. Hand-back notes use the recorded cheap model.")
    .volatile(),
  pricedCompaction: z.boolean().default(false)
    .description("Enable experimental plugin-owned priced cuts on non-OpenAI APIs (off by default; commits non-atomic compaction events).")
    .volatile(),
});

interface Logger {
  warn(message: string): void;
}
interface ServiceCtx {
  get?(name: string): unknown;
}
function getService<T>(ctx: Context | ServiceCtx, name: string): T | undefined {
  const candidate = ctx as unknown as { get?: (key: string) => unknown };
  return typeof candidate.get === "function" ? (candidate.get(name) as T | undefined) : undefined;
}
function logger(ctx: Context): Logger | undefined {
  return (ctx as unknown as { logger?: Logger }).logger;
}

/**
 * Adapt the sibling sol-pi-v2-bash-yield per-agent job controller to the
 * controller's JobsPort seam. Resolution is dynamic so plugin load order and
 * late agent attachment both work; without an enabled bash-yield plugin the
 * port behaves as no jobs and the controller treats bash as disabled.
 */
function createBashYieldJobsPort(ctx: Context, agent: unknown): JobsPort {
  const controller = () => {
    const service = getService<BashYieldService>(ctx, BASH_YIELD_SERVICE);
    return service?.enabled === true ? service.jobsFor(agent) : undefined;
  };
  return {
    execute: (def, id, params, signal, jobCtx) => {
      const jobs = controller();
      return jobs
        ? jobs.execute(def, id, params, signal, jobCtx)
        : Promise.resolve(def.execute(id, params, signal, undefined, jobCtx));
    },
    notices: (e, jobCtx) => controller()?.notices(e, jobCtx),
    deliveries: (jobCtx) => controller()?.deliveries(jobCtx) ?? [],
    outstanding: (strong, jobCtx, deliveries) => controller()?.outstanding(strong, jobCtx, deliveries) ?? [],
    handOver: (results, jobCtx) => {
      controller()?.handOver(results, jobCtx);
    },
    restore: (jobCtx) => {
      controller()?.restore(jobCtx);
    },
    endBatch: () => {
      controller()?.endBatch();
    },
  };
}

export interface CompactionServiceLike {
  compactIfNeeded?(
    agent: { session: Session; options?: { provider?: string; model?: string } },
    trigger: "pressure" | "context-overflow",
    signal: AbortSignal,
  ): Promise<unknown | null>;
}

/** Resolve preset compaction first, then host compaction (same seam as online-context-compact). */
export function resolveCompactionService(
  ctx: Context,
  agent: unknown,
): CompactionServiceLike | undefined {
  const presets = getService<{ serviceFor?(agent: unknown, name: string): unknown }>(
    ctx,
    "agentPresets",
  );
  return (
    (presets?.serviceFor?.(agent, "compaction") as CompactionServiceLike | undefined) ??
    getService<CompactionServiceLike>(ctx, "compaction")
  );
}

/** @deprecated Row `disabled` controls activation; kept for legacy SoL-Pi JSON diagnostics. */
export function v2HandoffEnabled(
  configured: boolean | undefined,
  projectConfig: boolean,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (configured !== undefined) return configured === true;
  if (/^(1|true|yes|on)$/iu.test(env.SOLPI_V2_HANDOFF ?? "")) return true;
  const fileConfig = loadSolPiConfig(process.cwd(), defaultAgentDir(), projectConfig);
  return fileConfig.v2Handoff === true;
}

interface SessionState {
  readonly session: Session;
  agent?: any;
  readonly registry: DshModelRegistry;
  readonly ctx: ControllerCtx;
  readonly controller: Controller;
  piHost: PiHost;
  internalSelection: boolean;
  restored: boolean;
  queue: Promise<void>;
  warnedNoAgent?: boolean;
}

const fingerprint = (value: unknown): string => {
  // Mirrors the controller's sha256 identity for durable note ranges.
  return requireHash(JSON.stringify(value));
};
import { createHash } from "node:crypto";
function requireHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function resolveSelection(state: SessionState): ModelRecord | undefined {
  const agent = state.agent;
  const selection =
    agent?.model?.current?.() ??
    state.session.requestHeader?.()?.config ??
    agent?.options ??
    undefined;
  let provider = selection?.provider;
  let model = selection?.model;
  let reasoningEffort = selection?.reasoningEffort;
  if (!provider || !model) {
    const entries = piEntriesFromSession(state.session);
    for (let i = entries.length - 1; i >= 0; i--) {
      const m = entries[i];
      const msg = m.message;
      if (m.type === "message" && msg?.role === "assistant" && msg.provider && msg.model) {
        provider = msg.provider;
        model = msg.model;
        break;
      }
    }
  }
  if (!provider || !model) return state.ctx.model ?? undefined;
  const record = state.registry.registerKnown(provider, model, {
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  });
  state.registry.ensurePairFor(record);
  state.ctx.model = record;
  return record;
}

function seedModelsFromEntries(state: SessionState): void {
  const entries = piEntriesFromSession(state.session);
  for (const e of entries) {
    if (e.type === "model_change" && e.provider && e.modelId) {
      const rec = state.registry.registerKnown(e.provider, e.modelId);
      state.registry.ensurePairFor(rec);
    } else if (e.type === "message" && e.message?.role === "assistant") {
      const m = e.message;
      if (m.provider && m.model) {
        const rec = state.registry.registerKnown(m.provider, m.model);
        state.registry.ensurePairFor(rec);
      }
    }
  }
  const { spans, active } = handoffsOf(entries);
  for (const span of spans) {
    state.registry.registerKnown(span.strong.provider, span.strong.id);
    state.registry.registerKnown(span.cheap.provider, span.cheap.id);
  }
  if (active) {
    state.registry.registerKnown(active.strong.provider, active.strong.id);
    state.registry.registerKnown(active.cheap.provider, active.cheap.id);
  }
}

export function apply(ctx: Context, config: Partial<Config> | PluginConfig = {}): void {
  const override = (value: ConfigSlot<string>): string | undefined =>
    configValue(value, "").trim() || undefined;
  const modelOverrides = {
    get handoff() { return override(config.handoffModel as ConfigSlot<string>); },
    get judge() { return override(config.judgeModel as ConfigSlot<string>); },
    get summary() { return override(config.summaryModel as ConfigSlot<string>); },
  };
  const pricedCompaction = (): boolean =>
    configValue(config.pricedCompaction as ConfigSlot<boolean>, false) === true;

  for (const eventType of [V2_EVENT, V2_RETRY_EVENT]) {
    if (!KNOWN_SESSION_EVENT_TYPES.has(eventType)) {
      (KNOWN_SESSION_EVENT_TYPES as unknown as Set<string>).add(eventType);
    }
  }

  const states = new Map<string, SessionState>();
  const agentsBySession = new Map<string, any>();
  const llm = getService<LlmCatalogLike>(ctx, "llm") ?? (ctx as any).llm;

  const appendEvent = (
    state: SessionState,
    type: string,
    data: unknown,
    opts?: unknown,
  ): boolean => {
    try {
      const session = state.session as any;
      if (opts === undefined) session.append(type, data);
      else session.append(type, data, opts);
      return true;
    } catch (error) {
      (logger(ctx) ?? console).warn(
        `[sol-pi-v2-handoff] append ${type} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  };

  const createState = (session: Session, agent?: any): SessionState => {
    const existing = states.get(String(session.id));
    if (existing) {
      if (agent && !existing.agent) existing.agent = agent;
      return existing;
    }
    const registry = new DshModelRegistry();
    const ctxView: ControllerCtx = {
      model: null,
      modelRegistry: registry,
      cwd: session.header?.cwd ?? (agent?.session?.header?.cwd ?? process.cwd()),
      mode: "print",
      modelOverrides,
      ui: { notify: (message) => (logger(ctx) ?? console).warn(message), setStatus: () => {} },
      sessionManager: {
        getBranch: () => piEntriesFromSession(session),
        getEntries: () => piEntriesFromSession(session),
      },
      llm: llm as any,
    };
    const state: SessionState = {
      session,
      agent,
      registry,
      ctx: ctxView,
      controller: undefined as unknown as Controller,
      piHost: undefined as unknown as PiHost,
      internalSelection: false,
      restored: false,
      queue: Promise.resolve(),
    };
    const piHost: PiHost = {
      appendEntry: (customType, data) => {
        const type = customType === "solpi-retry" ? V2_RETRY_EVENT : V2_EVENT;
        state.session.append(type as any, data as any);
        return true;
      },
      setModel: (model: ModelRecord) => {
        if (!state.agent) return false;
        const record = state.registry.registerKnown(model.provider, model.id, model);
        state.ctx.model = record;
        state.registry.ensurePairFor(record);
        state.internalSelection = true;
        try {
          state.agent.model.select({ provider: record.provider, model: record.id } as any);
        } catch {
          return false;
        } finally {
          state.internalSelection = false;
        }
        return true;
      },
      getThinkingLevel: () => {
        const current = state.ctx.model as any;
        return typeof current?.reasoningEffort === "string" ? current.reasoningEffort : undefined;
      },
      setThinkingLevel: (level: string) => {
        if (!state.agent) return;
        const current = state.ctx.model;
        if (!current) return;
        const next = { ...current, reasoningEffort: level } as ModelRecord;
        state.ctx.model = next;
        state.registry.ensure(next);
        state.internalSelection = true;
        try {
          state.agent.model.select({
            provider: next.provider,
            model: next.id,
            reasoningEffort: level,
          } as any);
        } finally {
          state.internalSelection = false;
        }
      },
      sendUserMessage: (content: string) => {
        if (!state.agent?.followup) return;
        state.agent.followup(
          createUserMessage({
            content: [{ type: "text", text: content }],
            source: { kind: "sol-pi-v2-handoff", form: "notice", summary: "SoL-Pi review" },
          }),
        );
      },
    };
    state.piHost = piHost;
    (state as any).controller = createController(piHost, {
      jobs: createBashYieldJobsPort(ctx, agent),
      bashDisabled: () => {
        const service = getService<BashYieldService>(ctx, BASH_YIELD_SERVICE);
        return service?.enabled !== true || service.jobsFor(agent) === undefined;
      },
    });
    states.set(String(session.id), state);
    return state;
  };

  const refresh = async (state: SessionState): Promise<void> => {
    seedModelsFromEntries(state);
    await state.registry.refresh(llm);
    resolveSelection(state);
  };

  const enqueue = (state: SessionState, task: () => Promise<void>): Promise<void> => {
    state.queue = state.queue.then(task, task).catch((error) => {
      (logger(ctx) ?? console).warn(
        `[sol-pi-v2-handoff] task failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    return state.queue;
  };

  const attachAgent = async (agent: any): Promise<SessionState> => {
    const state = createState(agent.session, agent);
    agentsBySession.set(String(agent.session.id), agent);
    await refresh(state);
    if (!state.restored) {
      state.restored = true;
      state.controller.restoreHandoff(state.ctx);
      state.controller.restoreCadence(state.ctx);
      state.controller.configure(state.ctx);
      state.controller.status(state.ctx);
    }
    return state;
  };

  const ensureAgentState = async (agent: any): Promise<SessionState> => {
    const existing = states.get(String(agent.session.id));
    if (existing?.restored && existing.agent) return existing;
    return attachAgent(agent);
  };

  const recordCheapNoteOnce = (state: SessionState, selection: any): void => {
    const s = state.controller.state;
    if (!s.main || !selection || sameModel(selection, s.main)) return;
    if (s.noted) return;
    s.noted = true;
    appendEvent(state, V2_EVENT, {
      version: "sol-pi-v2",
      kind: "applied",
      mechanism: "cheap-note",
    });
  };

  const applyReplacement = (
    state: SessionState,
    startSeq: number,
    endSeq: number,
    shadowedSeqs: number[],
    content: any[],
    sourceKind: "sol-pi-v2-handoff" | "sol-pi-v2-compaction",
    noticeSummary?: string,
  ): boolean => {
    const message = createUserMessage({
      content,
      source: {
        kind: sourceKind,
        ...(noticeSummary === undefined
          ? {}
          : { form: "notice" as const, summary: noticeSummary }),
      } as any,
    });
    return appendEvent(state, "user/message", message, {
      surfaceOp: { op: "replace", startSeq, endSeq },
      sourceEventSeqs: shadowedSeqs,
    });
  };

  const applyHandbackNotes = async (state: SessionState): Promise<void> => {
    const session = state.session;
    const entries = piEntriesFromSession(session);
    const { owned, active } = handoffsOf(entries);
    if (!owned.size) return;
    const strong = state.controller.state.main ?? state.ctx.model;
    if (!strong) return;
    const surface = piSurfaceView(session);
    const surfaceList = surface.entries;
    const applied = new Set<string>();
    for (const e of entries) {
      if (
        ((e.type === "custom" && e.customType === "sol-pi-v2") || e.type === "sol-pi/v2") &&
        e.data?.mechanism === "handback-note-applied" &&
        typeof e.data.stint === "string"
      )
        applied.add(e.data.stint);
    }

    type Stint = { start: number; end: number; span: any; turnKey: any };
    const stints: Stint[] = [];
    let cur: Stint | null = null;
    surfaceList.forEach((item, index) => {
      const m = item.message;
      const entryId = m?.role === "assistant" ? String(item.seq) : null;
      const turn = entryId ? owned.get(entryId) : undefined;
      const span =
        turn && sameModel(turn.span.strong, strong) && sameModel(turn.span.cheap, m)
          ? turn.span
          : null;
      if (cur && !(span === cur.span || m?.role === "toolResult")) {
        const c = cur;
        stints.push({ ...c, end: index });
        cur = null;
      }
      if (span && !cur) cur = { start: index, end: index, span, turnKey: turn!.key };
    });
    const tailCur = cur as Stint | null;
    if (tailCur) stints.push({ ...tailCur, end: surfaceList.length });

    for (const stint of stints) {
      const span = stint.span;
      if (span === active && state.controller.state.main) continue;
      const part = surfaceList.slice(stint.start, stint.end).map((x) => x.message);
      if (!part.length) continue;
      const range = fingerprint(part);
      let attempt = 1;
      let note: string | null = null;
      for (const e of entries) {
        const isV2 =
          (e.type === "custom" && e.customType === "sol-pi-v2") || e.type === "sol-pi/v2";
        const d = isV2 && e.data;
        if (!d || !(d.stint === span.id || span.keys.has(d.stint))) continue;
        if (
          d.mechanism === "handback-note" &&
          d.note &&
          d.steps === part.length &&
          (d.range === undefined || d.range === range)
        )
          note = d.note;
        if (d.mechanism === "handback-note-attempt" || d.mechanism === "handback-note")
          attempt = Math.max(attempt, (d.attempt ?? attempt) + 1);
      }
      if (!note && String(strong.api) === "anthropic-messages" && attempt > 3) note = NO_NOTE;
      if (!note) continue;
      if (applied.has(String(span.id))) continue;
      const rangeEvents = surfaceList.slice(stint.start, stint.end);
      const valid = rangeEvents.every(
        (x) => x.event.type === "assistant/message" || x.event.type === "tool/result",
      );
      if (!valid) {
        (logger(ctx) ?? console).warn(
          "[sol-pi-v2-handoff] cannot replace a stint range containing non-stint surface nodes; leaving cheap steps visible",
        );
        continue;
      }
      const shadowed = rangeEvents.map((x) => x.seq);
      const allNodes = surfaceEvents(session).map((x) => x.seq);
      const firstPos = allNodes.indexOf(shadowed[0]!);
      const lastPos = allNodes.indexOf(shadowed[shadowed.length - 1]!);
      const between = firstPos >= 0 && lastPos >= firstPos ? allNodes.slice(firstPos, lastPos + 1) : [];
      if (between.length !== shadowed.length) {
        (logger(ctx) ?? console).warn(
          "[sol-pi-v2-handoff] cannot replace a stint with interspersed system/developer nodes; leaving cheap steps visible",
        );
        continue;
      }
      const content: any[] = [{ type: "text", text: `${NOTE_HEAD}\n\n${note}` }];
      if (Array.isArray(strong.input) && strong.input.includes("image")) {
        const images = rangeEvents
          .flatMap((x) => (Array.isArray(x.message?.content) ? x.message.content : []))
          .filter((b: any) => b?.type === "image" && b.attachment)
          .slice(-2);
        content.push(...images);
      }
      const ok = applyReplacement(
        state,
        shadowed[0]!,
        shadowed[shadowed.length - 1]!,
        shadowed,
        content,
        "sol-pi-v2-handoff",
        "SoL-Pi hand-off note",
      );
      if (ok) {
        applied.add(String(span.id));
        appendEvent(state, V2_EVENT, {
          version: "sol-pi-v2",
          kind: "applied",
          mechanism: "handback-note-applied",
          stint: span.id,
          startSeq: shadowed[0],
          endSeq: shadowed[shadowed.length - 1],
          note,
        });
      }
    }
  };

  const applyPricedCompaction = async (
    state: SessionState,
    agent: any,
    payload: any,
  ): Promise<void> => {
    const session = state.session;
    let draft: any = null;
    let out = await state.controller.onTurnEnd(piTurnEndEvent(session), state.ctx);
    if (state.controller.state.pending) {
      await state.controller.state.pending.promise;
      if (state.controller.state.closed) return;
      out = await state.controller.onTurnEnd(piTurnEndEvent(session), state.ctx);
    }
    draft = out?.entries?.find((e: any) => e.type === "compaction");
    if (!draft) return;
    const allSurface = surfaceEvents(session);
    const keptPos = allSurface.findIndex((x) => x.seq === Number(draft.firstKeptEntryId));
    const replacement = translatePricedCompaction(
      state,
      session,
      allSurface,
      keptPos,
      draft,
      payload?.turn ?? null,
    );
    if (!replacement) {
      const compaction = resolveCompactionService(ctx, agent);
      if (compaction?.compactIfNeeded && payload?.signal && !payload.signal.aborted) {
        try {
          await compaction.compactIfNeeded(
            {
              session,
              options: {
                ...(payload.modelSelection?.provider === undefined
                  ? {}
                  : { provider: payload.modelSelection.provider }),
                ...(payload.modelSelection?.model === undefined
                  ? {}
                  : { model: payload.modelSelection.model }),
              },
            },
            "pressure",
            payload.signal,
          );
        } catch (error) {
          (logger(ctx) ?? console).warn(
            `[sol-pi-v2-handoff] compaction service fallback failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  };

  const translatePricedCompaction = (
    state: SessionState,
    session: Session,
    allSurface: { event: SessionEvent; seq: number }[],
    keptPos: number,
    draft: any,
    turn: number | null,
  ): boolean => {
    const startPos = allSurface.findIndex((x) => x.event.type !== "system/message");
    if (startPos < 0 || keptPos <= startPos) return false;
    const shadowedEntries = allSurface.slice(startPos, keptPos);
    const shadowed = shadowedEntries.map((x) => x.seq);
    const compactionId = randomUUID() as any;
    const summaryText = String(draft.summary ?? "");
    const summaryBlocks = [{ type: "text" as const, text: summaryText }];
    const usage = mapUsage(draft.usage);
    const compacted = draft.details?.solpi ?? {};
    try {
      session.append("compaction/start" as any, {
        compactionId,
        ...(turn === null ? {} : { turn }),
      } as any);
      session.append("compaction/summary" as any, {
        compactionId,
        summary: summaryBlocks,
        rawOutput: summaryBlocks,
        llmStreamCall: true,
        shadowedRange: { start: shadowed[0]!, end: shadowed[shadowed.length - 1]! },
        shadowedSeqs: shadowed,
        shadowedTokenCount: Number(draft.details?.solpi?.gate?.X ?? 0),
        provider: String(compacted.cheap_model ?? "").split("/")[0] ?? "unknown",
        model: String(compacted.cheap_model ?? "").split("/").slice(1).join("/") || "unknown",
        ...(usage === undefined ? {} : { usage }),
        details: {
          solpi: {
            version: "sol-pi-v2",
            summary: compacted.summary ?? summaryText,
            files: compacted.files ?? [],
            ...compacted,
          },
        },
      } as any);
      const ok = appendEvent(
        state,
        "user/message",
        createUserMessage({
          content: summaryBlocks,
          source: { kind: "sol-pi-v2-compaction" } as any,
        }),
        {
          surfaceOp: {
            op: "replace",
            startSeq: shadowed[0]!,
            endSeq: shadowed[shadowed.length - 1]!,
          },
          sourceEventSeqs: shadowed,
        },
      );
      if (!ok) throw new Error("compaction replacement append failed");
      session.append("compaction/end" as any, { compactionId, ...(turn === null ? {} : { turn }) } as any);
      appendEvent(state, V2_EVENT, {
        version: "sol-pi-v2",
        kind: "applied",
        mechanism: "priced-compaction",
        ...compacted,
      });
      return true;
    } catch (error) {
      (logger(ctx) ?? console).warn(
        `[sol-pi-v2-handoff] priced compaction failed to commit: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  };

  const maybeGenerateNotes = async (state: SessionState): Promise<void> => {
    const surface = piSurfaceView(state.session);
    await state.controller.handBackView({ messages: surface.messages }, state.ctx, false);
    await applyHandbackNotes(state);
  };

  const syncSelection = (state: SessionState, selection: any, manual: boolean): void => {
    if (!selection?.provider || !selection?.model) return;
    const record = state.registry.registerKnown(selection.provider, selection.model, {
      ...(selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: selection.reasoningEffort }),
    });
    state.ctx.model = record;
    state.registry.ensurePairFor(record);
    if (manual && !state.internalSelection) {
      state.controller.modelSelected({ model: record, source: "set" });
    }
  };

  // System prompt section replaces Pi's per-request context rewrite: while the cheap model
  // is selected the note is part of the assembled system prompt, and empty otherwise.
  const systemPrompt = getService<any>(ctx, "systemPrompt");
  if (systemPrompt?.section) {
    const dispose = systemPrompt.section({
      name: "sol-pi:v2-handoff",
      order: 450,
      interpolate: false,
      retirement: "The SoL-Pi v2 hand-off note no longer applies.",
      text: (assemblyCtx: any) => {
        const state = states.get(String(assemblyCtx?.session?.id ?? ""));
        if (!state) return "";
        const s = state.controller.state;
        if (!s.main) return "";
        const selection = assemblyCtx?.modelSelection;
        if (!selection) return "";
        const selectedId = selection.model ?? selection.id;
        if (selection.provider === s.main.provider && selectedId === s.main.id) return "";
        const measured = state.controller.gpu || s.sawImage;
        return measured ? CHEAP_NOTE + MEASURED_CHEAP_NOTE : CHEAP_NOTE;
      },
    });
    if (typeof (ctx as any).effect === "function") {
      (ctx as any).effect(() => dispose);
    }
  }

  ctx.on("agent/created", async (payload: any) => {
    await attachAgent(payload.agent);
    return undefined;
  });

  ctx.on("session/event", (session: Session, event: SessionEvent) => {
    const state = states.get(String(session.id));
    if (!state) return;
    if (event.type === "model/selection") {
      const selection = event.data as any;
      if (state.internalSelection) {
        // state.ctx.model already updated by piHost.setModel/setThinkingLevel
        return;
      }
      syncSelection(state, selection, true);
      return;
    }
    if (event.type === "assistant/message") {
      const msgEvent = event as SessionEvent<"assistant/message">;
      const msg = msgEvent.data.message;
      const provider = msg.source?.provider;
      const model = msg.source?.model;
      if (provider && model) {
        const record = state.registry.registerKnown(provider, model);
        state.ctx.model = record;
        state.registry.ensurePairFor(record);
      }
      const piEntries = piEntriesFromSession(session);
      const last = piEntries.filter((e) => e.type === "message").at(-1)?.message;
      if (!last || last.role !== "assistant") return;
      if (!state.controller.state.sawImage) {
        state.controller.noteImages({ context: piEventContext(session) });
      }
      state.controller.maybeJudge(state.ctx, {
        message: last,
        context: piEventContext(session),
      });
      const message = { ...last };
      void enqueue(state, async () => {
        await refresh(state);
        await state.controller.switchAtTurnEnd(state.ctx, { message });
      });
    }
  });

  ctx.on("agent/pre-step", async (payload: any, next: () => Promise<any>) => {
    const decision = await next();
    if (decision.kind === "reject") return decision;
    const agent = payload.agent;
    const state = await ensureAgentState(agent);
    await refresh(state);
    await state.queue;
    syncSelection(state, payload.modelSelection, false);
    if (!state.controller.state.sawImage) {
      state.controller.noteImages({ context: piEventContext(agent.session) });
    }
    recordCheapNoteOnce(state, payload.modelSelection);
    // Ensure any pending hand-off/return switch requested by the judge is applied before
    // the following step. The current step selection was captured before this waterfall.
    if (state.controller.state.want) {
      await state.controller.switchAtTurnEnd(state.ctx, { message: lastAssistantMessage(state) ?? {} });
      resolveSelection(state);
    }
    await maybeGenerateNotes(state);
    if (pricedCompaction() && String(state.ctx.model?.api) !== "openai-responses") {
      try {
        await applyPricedCompaction(state, agent, payload);
      } catch (error) {
        (logger(ctx) ?? console).warn(
          `[sol-pi-v2-handoff] priced compaction error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return decision;
  });

  ctx.on("agent/turn-stopping", async (payload: any) => {
    const agent = payload?.agent;
    if (!agent) return;
    const state = await ensureAgentState(agent);
    await refresh(state);
    await state.queue;
    const selection = resolveSelection(state);
    if (selection) syncSelection(state, selection, false);
    if (!state.controller.state.sawImage) {
      state.controller.noteImages({ context: piEventContext(agent.session) });
    }
    const last = lastAssistantMessage(state);
    if (last) await state.controller.switchAtTurnEnd(state.ctx, { message: last });
    await maybeGenerateNotes(state);
  });

  ctx.on("agent/status", (payload: any) => {
    if (payload?.status !== "idle" || !payload.agent) return;
    const state = states.get(String(payload.agent.session.id));
    if (!state) return;
    void enqueue(state, async () => {
      await refresh(state);
      await state.controller.onAgentEnd(state.ctx);
      await maybeGenerateNotes(state);
    });
  });

  // Attach to already-live agents (testkit and late-loaded plugin compositions).
  const agents = getService<{ list?(): readonly any[] }>(ctx, "agents");
  for (const agent of agents?.list?.() ?? []) {
    void attachAgent(agent);
  }

}

function mapUsage(usage: any): any {
  if (!usage || typeof usage !== "object") return undefined;
  return {
    inputTokens: usage.input ?? usage.inputTokens ?? 0,
    outputTokens: usage.output ?? usage.outputTokens ?? 0,
    cacheReadTokens: usage.cacheRead ?? usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWrite ?? usage.cacheWriteTokens ?? 0,
  };
}

function lastAssistantMessage(state: SessionState): any {
  const surface = piSurfaceView(state.session);
  for (let i = surface.messages.length - 1; i >= 0; i--) {
    const m = surface.messages[i];
    if (m?.role === "assistant") return m;
  }
  return undefined;
}

export {
  createController,
  piEntriesFromSession,
  piSurfaceView,
  handoffsOf,
};
export type { Controller, PiHost };
