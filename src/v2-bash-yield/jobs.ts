/**
 * Pure background job registry ported from SoL-Pi v2 `v2/pi/lib/jobs.js`.
 * Tracks yielded bash jobs, persists/restores lifecycle records, coalesces
 * completion notices onto later tool results, and enforces job count limits.
 */

import { channel } from "node:diagnostics_channel";
import { AsyncLocalStorage } from "node:async_hooks";
import { DEFAULT_MAX_JOBS, type ModelLike } from "./constants.js";

export const V2_CUSTOM_TYPE = "sol-pi-v2";
export const DSH_EVENT_TYPE = "sol-pi/v2-bash-yield";

const CLIP_MAX_CHARS = 4000;
const CLIP_EDGE_CHARS = 1950;

const shellScope = new AsyncLocalStorage<(event: ChildProcessEvent) => void>();
const childrenChannel = channel("child_process");

interface ChildProcessEvent {
  process?: {
    pid?: number;
    exitCode?: number | null;
    signalCode?: string | null;
  };
}

export interface TextBlockLike {
  readonly type: string;
  readonly text?: string;
}

export interface JobResultRecord {
  readonly job: number;
  readonly command: string;
  readonly minutes?: number;
  readonly text?: string;
  readonly failed?: boolean;
  readonly exitCode?: number | null;
  readonly missing?: boolean;
  readonly launch?: string;
  readonly dshJobId?: string;
}

export interface JobEndItem {
  readonly launch?: string;
  readonly job: number;
  readonly minutes?: number;
  readonly failed?: boolean;
  readonly missing?: boolean;
}

export interface JobDelivery {
  readonly job: number;
  readonly launch: string;
  readonly toolCallId: string;
  readonly stint?: string;
  readonly text: string;
}

export interface JobEntry {
  readonly id?: string;
  readonly seq?: number;
  readonly type?: string;
  readonly customType?: string;
  readonly data?: Record<string, any>;
  readonly message?: {
    readonly role?: string;
    readonly toolCallId?: string;
    readonly content?: readonly TextBlockLike[];
  };
}

export interface JobContext {
  readonly model?: ModelLike;
  readonly sessionManager?: {
    getBranch?(): readonly JobEntry[];
  };
  readonly session?: {
    snapshotEvents?(): readonly JobEntry[];
  };
}

export interface LiveJobs {
  readonly results: Map<string, JobResultRecord | null>;
  complete?: (launch: string, result: JobResultRecord) => void;
}

export interface BashExecutionResultLike {
  readonly content?: readonly TextBlockLike[];
  readonly details?: Record<string, unknown>;
  readonly isError?: boolean;
  readonly structuredContent?: {
    readonly output?: string;
    readonly truncated?: boolean;
    readonly exit_code?: number | null;
    readonly wall_time_seconds?: number;
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

export interface BashDefinitionLike {
  execute(
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: JobContext,
  ): Promise<BashExecutionResultLike>;
}

export interface NoticeInput {
  readonly toolCallId?: string;
  readonly parentToolCallId?: string;
  readonly content?: readonly TextBlockLike[];
  readonly structuredContent?: unknown;
}

export interface NoticeOutput {
  readonly content: TextBlockLike[];
  readonly structuredContent?: unknown;
}

export interface TrackedJobSummary {
  readonly launch: string;
  readonly job: number;
  readonly command: string;
  readonly status: "running" | "completed" | "missing";
  readonly result: JobResultRecord | null;
}

export interface ClockLike {
  now(): number;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

export interface BackgroundJobsOptions {
  readonly log: (entry: Record<string, unknown>) => boolean;
  readonly now?: () => number;
  readonly clock?: Pick<ClockLike, "setTimeout" | "clearTimeout">;
  readonly waitFor: (model: ModelLike | undefined, ctx?: JobContext) => number;
  readonly yieldText: (minutes: number, job: number, pid?: number | null, dshJobId?: string) => string;
  readonly live?: LiveJobs;
  readonly warn?: (ctx: JobContext, code: string, message: string) => void;
  readonly maxJobs?: number | (() => number);
  readonly sameModel?: (a: unknown, b: unknown) => boolean;
}

export interface BackgroundJobsController {
  execute(
    def: BashDefinitionLike,
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    ctx: JobContext,
    hooks?: {
      readonly dshJobId?: string;
      readonly onAbort?: () => void;
      readonly onYield?: (job: number, launch: string) => void;
      readonly onComplete?: (result: JobResultRecord) => void;
    },
  ): Promise<BashExecutionResultLike>;
  notices(e: NoticeInput, ctx: JobContext): NoticeOutput | undefined;
  deliveries(ctx: JobContext): JobDelivery[];
  outstanding(strong: unknown, ctx: JobContext, results?: JobDelivery[]): JobDelivery[];
  handOver(results: readonly JobDelivery[], ctx: JobContext): void;
  restore(ctx: JobContext): void;
  endBatch(): void;
  list(): TrackedJobSummary[];
  stop(launchOrJob: string | number): boolean;
  dispose(): void;
}

interface HandoffSpan {
  readonly id: string;
  readonly start: number;
  readonly end: number | null;
  readonly strong?: unknown;
  readonly cheap?: unknown;
}

/** Clip long job output to a bounded head and tail, matching v2 `lib/jobs.js`. */
export function clip(text: string): string {
  if (text.length <= CLIP_MAX_CHARS) return text;
  const omitted = text.length - CLIP_EDGE_CHARS * 2;
  return `${text.slice(0, CLIP_EDGE_CHARS)}\n[... ${omitted} chars omitted ...]\n${text.slice(-CLIP_EDGE_CHARS)}`;
}

/** Format a completed or missing background job into a model-visible notice block. */
export function jobText(j: JobResultRecord): string {
  if (j.missing) {
    return (
      `[Background job ${j.job} result not captured: ${j.command}]\n` +
      "The previous process ended before this result was captured. Rerun the command or check its output."
    );
  }
  const failedPrefix = j.failed ? "failed; " : "";
  const exitLabel = j.exitCode ?? "unknown";
  return `[Background job ${j.job} ended after ${j.minutes ?? 0} min (${failedPrefix}exit ${exitLabel}): ${j.command}]\n${j.text ?? ""}`;
}

function defaultSameModel(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftId = left.id ?? left.model;
  const rightId = right.id ?? right.model;
  return left.provider === right.provider && leftId != null && leftId === rightId;
}

function entryId(entry: JobEntry): string | undefined {
  if (typeof entry.id === "string" && entry.id.length > 0) return entry.id;
  if (typeof entry.seq === "number") return String(entry.seq);
  return undefined;
}

function isSolPiData(entry: JobEntry): Record<string, any> | undefined {
  if (entry.type === "custom" && entry.customType === V2_CUSTOM_TYPE && entry.data) {
    return entry.data;
  }
  if (entry.type === DSH_EVENT_TYPE && entry.data) {
    return entry.data;
  }
  return undefined;
}

function toolResultMessageOf(entry: JobEntry): { toolCallId?: string; content?: readonly TextBlockLike[] } | undefined {
  if (entry.message?.role === "toolResult") {
    return entry.message;
  }
  if (entry.type === "tool/result" && entry.data?.message) {
    const msg = entry.data.message as { role?: string; toolCallId?: string; content?: readonly TextBlockLike[] };
    if (msg.role === "tool" || msg.role === "toolResult") return msg;
  }
  return undefined;
}

function handoffsOf(
  entries: readonly JobEntry[],
): { spans: HandoffSpan[]; active: HandoffSpan | undefined } {
  const spans: HandoffSpan[] = [];
  let active: HandoffSpan | undefined;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const data = isSolPiData(entry);
    if (!data) continue;
    if (data.mechanism === "momentum-switch") {
      if (active) {
        spans[spans.length - 1] = { ...active, end: index };
        active = undefined;
      }
      if (data.strong && data.cheap) {
        const id = entryId(entry) ?? `span-${index}`;
        const span: HandoffSpan = {
          id,
          start: index,
          end: null,
          strong: data.strong,
          cheap: data.cheap,
        };
        spans.push(span);
        active = span;
      }
    } else if (data.mechanism === "handback" && active) {
      const closed: HandoffSpan = { ...active, end: index };
      spans[spans.length - 1] = closed;
      active = undefined;
    }
  }
  return { spans, active };
}

/**
 * Create a background job controller with v2 persistence, coalescing,
 * delivery confirmation, and cleanup semantics.
 */
export function backgroundJobs(options: BackgroundJobsOptions): BackgroundJobsController {
  const {
    log,
    now = () => Date.now(),
    clock = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) },
    waitFor,
    yieldText: formatYieldText,
    live = { results: new Map<string, JobResultRecord | null>() },
    warn,
    maxJobs = DEFAULT_MAX_JOBS,
    sameModel = defaultSameModel,
  } = options;
  const maxJobsLimit = (): number => (typeof maxJobs === "function" ? maxJobs() : maxJobs);

  const jobs = new Map<string, JobResultRecord | null>();
  const commands = new Map<string, { job: number; command: string }>();
  const handed = new Map<string, string | null>();
  const reserved = new Set<string>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const activeAbortHooks = new Map<string, () => void>();
  let restored = false;
  let offered = false;
  let disposed = false;
  let next = 0;

  const entriesOf = (ctx: JobContext | undefined): readonly JobEntry[] => {
    if (ctx?.sessionManager?.getBranch) return ctx.sessionManager.getBranch();
    if (ctx?.session?.snapshotEvents) return ctx.session.snapshotEvents();
    return [];
  };

  const compactionOf = (ctx: JobContext | undefined): string | null => {
    const entries = entriesOf(ctx);
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.type === "compaction") return entryId(entry) ?? null;
    }
    return null;
  };

  function pruneIfNeeded(ctx: JobContext | undefined): void {
    const limit = maxJobsLimit();
    if (jobs.size <= limit) return;
    const deliveredSet = new Set(deliveries(ctx).map((d) => d.launch));
    for (const [launch, result] of jobs) {
      if (jobs.size <= limit) break;
      if (result !== null && deliveredSet.has(launch) && !reserved.has(launch)) {
        jobs.delete(launch);
        commands.delete(launch);
      }
    }
  }

  function restore(ctx: JobContext): void {
    if (restored) return;
    restored = true;
    const launches = new Map<number, string>();
    for (const entry of entriesOf(ctx)) {
      const data = isSolPiData(entry);
      if (!data) continue;
      const id = entryId(entry);
      if (data.mechanism === "bash-yield" && id) {
        const jobNum = Number(data.job);
        next = Math.max(next, Number.isFinite(jobNum) ? jobNum : 0);
        launches.set(jobNum, id);
        const command = typeof data.command === "string" ? data.command : "(command unavailable in older session)";
        commands.set(id, { job: jobNum, command });
        jobs.set(
          id,
          live.results.has(id)
            ? null
            : { job: jobNum, command, missing: true },
        );
      }
      if (data.mechanism === "bash-yield-result") {
        const launch = (typeof data.launch === "string" ? data.launch : undefined) ?? launches.get(Number(data.job));
        if (launch && jobs.has(launch)) {
          jobs.set(launch, data as JobResultRecord);
        }
      }
      if (data.mechanism === "bash-yield-end") offered = true;
      if (data.mechanism === "bash-yield-handover" && Array.isArray(data.jobs)) {
        for (const jobRef of data.jobs) {
          const launch = typeof jobRef === "number" ? launches.get(jobRef) : String(jobRef);
          if (launch) handed.set(launch, (data.compaction as string | null | undefined) ?? null);
        }
      }
    }
    live.complete = (launch, result) => {
      if (disposed) return;
      if (jobs.get(launch) !== null || !entriesOf(ctx).some((e) => entryId(e) === launch)) return;
      if (log({ kind: "applied", mechanism: "bash-yield-result", launch, ...result })) {
        jobs.set(launch, result);
      }
    };
    for (const [launch, result] of live.results) {
      if (result) live.complete(launch, result);
    }
  }

  function deliveries(ctx: JobContext | undefined): JobDelivery[] {
    restore(ctx ?? {});
    if (!offered) return [];
    const entries = entriesOf(ctx);
    const { spans } = handoffsOf(entries);
    const confirmed = new Map<string, JobDelivery>();
    const carriers: Array<{ at: number; toolCallId?: string; content?: readonly TextBlockLike[] }> = [];
    for (let at = 0; at < entries.length; at++) {
      const msg = toolResultMessageOf(entries[at]!);
      if (msg) carriers.push({ at, ...msg });
    }
    const launches = new Map<number, string>();
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      const data = isSolPiData(entry);
      if (!data) continue;
      if (data.mechanism === "bash-yield") {
        const id = entryId(entry);
        if (id) launches.set(Number(data.job), id);
      }
      if (data.mechanism !== "bash-yield-end" || !Array.isArray(data.jobs)) continue;
      for (let i = 0; i < data.jobs.length; i++) {
        const item = data.jobs[i] as JobEndItem;
        const { job, minutes, failed } = item;
        const launch = item.launch ?? launches.get(job);
        if (!launch) continue;
        const jobRecord = jobs.get(launch);
        if (confirmed.has(launch) || !jobRecord) continue;
        const prefix = data.toolCallId
          ? jobText(jobRecord)
          : `[Background job ${job} ended after ${minutes ?? 0} min${failed ? " (failed)" : ""}: `;
        const nextLaunch = !data.toolCallId
          ? entries.findIndex((e, at) => {
              if (at <= index) return false;
              const d = isSolPiData(e);
              return d?.mechanism === "bash-yield" && Number(d.job) === job;
            })
          : -1;
        const carrier = carriers.find(
          (m) =>
            m.at > index &&
            (data.toolCallId ? m.toolCallId === data.toolCallId : nextLaunch < 0 || m.at < nextLaunch) &&
            m.content?.some((b) => b.text?.includes(`\n\n${prefix}`)),
        );
        if (!carrier?.toolCallId) continue;
        const stint =
          (typeof data.stint === "string" ? data.stint : undefined) ??
          spans.find((s) => s.start < carrier.at && (s.end == null || carrier.at < s.end))?.id;
        const block = carrier.content?.find((b) => b.text?.includes(`\n\n${prefix}`))?.text ?? "";
        const legacy = (): string => {
          const nextJob = (data.jobs[i + 1] as JobEndItem | undefined)?.job;
          const notice = block
            .slice(block.indexOf(`\n\n${prefix}`) + 2)
            .split(`\n\n[Background job ${nextJob} ended after `)[0]!;
          const start = notice.indexOf("]\n") + 2;
          return start > 1 ? notice.slice(0, start) + clip(notice.slice(start)) : clip(notice);
        };
        confirmed.set(launch, {
          job,
          launch,
          toolCallId: carrier.toolCallId,
          ...(stint === undefined ? {} : { stint }),
          text: data.toolCallId ? prefix : legacy(),
        });
      }
    }
    return [...confirmed.values()];
  }

  async function execute(
    def: BashDefinitionLike,
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    ctx: JobContext,
    hooks?: {
      readonly dshJobId?: string;
      readonly onAbort?: () => void;
      readonly onYield?: (job: number, launch: string) => void;
      readonly onComplete?: (result: JobResultRecord) => void;
    },
  ): Promise<BashExecutionResultLike> {
    restore(ctx);
    if (signal?.aborted) {
      hooks?.onAbort?.();
      throw Object.assign(new Error("Tool execution aborted"), { code: "ABORTED", name: "AbortError" });
    }

    let child: ChildProcessEvent["process"] | null | undefined;
    const capture = (event: ChildProcessEvent): void => {
      if (shellScope.getStore() === capture) {
        child = child === undefined ? event.process : null;
      }
    };
    childrenChannel.subscribe(capture as (message: unknown) => void);

    type RaceResult =
      | { kind: "settled"; r: BashExecutionResultLike; err?: undefined }
      | { kind: "settled"; err: unknown; r?: undefined }
      | { kind: "timeout" }
      | { kind: "aborted" };

    const run = Promise.resolve()
      .then(() => shellScope.run(capture, () => def.execute(id, params, signal, undefined, ctx)))
      .then(
        (r): RaceResult => ({ kind: "settled", r }),
        (err): RaceResult => ({ kind: "settled", err }),
      );

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbortListener: (() => void) | undefined;
    const wait = waitFor(ctx?.model, ctx);

    const racePromises: Promise<RaceResult>[] = [
      run,
      new Promise<RaceResult>((resolve) => {
        timer = clock.setTimeout(() => resolve({ kind: "timeout" }), wait);
        activeTimers.add(timer);
      }),
    ];

    if (signal) {
      racePromises.push(
        new Promise<RaceResult>((resolve) => {
          onAbortListener = () => resolve({ kind: "aborted" });
          signal.addEventListener("abort", onAbortListener, { once: true });
        }),
      );
    }

    const first = await Promise.race(racePromises);
    if (timer !== undefined) {
      clock.clearTimeout(timer);
      activeTimers.delete(timer);
    }
    if (signal && onAbortListener) {
      signal.removeEventListener("abort", onAbortListener);
    }
    childrenChannel.unsubscribe(capture as (message: unknown) => void);

    if (first.kind === "aborted") {
      hooks?.onAbort?.();
      throw Object.assign(new Error("Tool execution aborted"), { code: "ABORTED", name: "AbortError" });
    }
    if (first.kind === "settled") {
      if ("err" in first && first.err !== undefined) throw first.err;
      return first.r!;
    }

    const activeCount = [...jobs.values()].filter((v) => v === null).length;
    const activeLimit = maxJobsLimit();
    if (activeCount >= activeLimit) {
      warn?.(
        ctx,
        "bash-yield-limit",
        `Active background job limit (${activeLimit}) reached; waiting for ordinary bash result.`,
      );
      const settled = await run;
      if (settled.kind === "settled" && "err" in settled && settled.err !== undefined) throw settled.err;
      return (settled as { kind: "settled"; r: BashExecutionResultLike }).r;
    }

    const job = ++next;
    const t0 = now();
    const waited = Math.round(wait / 60_000);
    const command = String(params?.command ?? "");
    const logged = log({ kind: "applied", mechanism: "bash-yield", job, command });
    const entry = logged ? entriesOf(ctx).at(-1) : undefined;
    const launch = entry ? entryId(entry) : undefined;
    const entryData = entry ? isSolPiData(entry) : undefined;
    if (!launch || entryData?.mechanism !== "bash-yield" || Number(entryData.job) !== job) {
      warn?.(ctx, "bash-yield-untracked", "Cannot record this job on the selected branch; waiting for its ordinary bash result.");
      const settled = await run;
      if (settled.kind === "settled" && "err" in settled && settled.err !== undefined) throw settled.err;
      return (settled as { kind: "settled"; r: BashExecutionResultLike }).r;
    }

    live.results.set(launch, null);
    jobs.set(launch, null);
    commands.set(launch, { job, command });
    if (hooks?.onAbort) activeAbortHooks.set(launch, hooks.onAbort);
    hooks?.onYield?.(job, launch);

    void run.then((settled) => {
      activeAbortHooks.delete(launch);
      if (disposed) return;
      const r = settled.kind === "settled" ? settled.r : undefined;
      const err = settled.kind === "settled" ? settled.err : undefined;
      const text = err
        ? String((err as Error)?.message ?? err)
        : r?.structuredContent?.output ??
          (r?.content ?? [])
            .filter((b) => b?.type === "text")
            .map((b) => b.text ?? "")
            .join("\n");
      const matchedExit = text.match(/Command exited with code (\d+)/)?.[1] ?? text.match(/\[exit code: (\d+)\]/)?.[1];
      const exitCode =
        r?.structuredContent?.exit_code ??
        (matchedExit !== undefined ? Number(matchedExit) : err || r?.isError ? null : 0);
      const result: JobResultRecord = {
        job,
        command,
        minutes: Math.round(waited + (now() - t0) / 60_000),
        text: clip(text),
        failed: Boolean(err || r?.isError || (exitCode !== null && exitCode !== 0)),
        exitCode,
        ...(hooks?.dshJobId ? { dshJobId: hooks.dshJobId } : {}),
      };
      live.results.set(launch, result);
      live.complete?.(launch, result);
      hooks?.onComplete?.(result);
      pruneIfNeeded(ctx);
    });

    const pid = child && child.exitCode === null && child.signalCode === null ? child.pid : null;
    const text = formatYieldText(waited, job, pid ?? null, hooks?.dshJobId);
    return {
      content: [{ type: "text", text }],
      details: { job, ...(hooks?.dshJobId ? { jobId: hooks.dshJobId } : {}) },
      structuredContent: {
        output: text,
        truncated: false,
        exit_code: -1,
        wall_time_seconds: waited * 60,
      },
    };
  }

  function notices(e: NoticeInput, ctx: JobContext): NoticeOutput | undefined {
    restore(ctx);
    if (e?.parentToolCallId || !e?.toolCallId || !jobs.size) return undefined;
    const delivered = new Set(deliveries(ctx).map((j) => j.launch));
    const entries = entriesOf(ctx);
    const done: Array<[string, JobResultRecord]> = [];
    for (const [launch, result] of jobs) {
      if (result && !delivered.has(launch) && !reserved.has(launch)) {
        done.push([launch, result]);
      }
    }
    if (!done.length) return undefined;
    const { active } = handoffsOf(entries);
    const stint = active && sameModel(ctx?.model, active.cheap) ? active.id : undefined;
    const recorded = log({
      kind: "applied",
      mechanism: "bash-yield-end",
      toolCallId: e.toolCallId,
      ...(stint ? { stint } : {}),
      jobs: done.map(([launch, { job, minutes, failed, missing }]) => ({
        launch,
        job,
        minutes,
        failed,
        missing,
      })),
    });
    if (!recorded) {
      warn?.(ctx, "bash-notice-skipped", "Cannot record the background delivery; not forwarding its output.");
      return undefined;
    }
    offered = true;
    for (const [launch] of done) reserved.add(launch);
    pruneIfNeeded(ctx);
    const text = done.map(([, result]) => jobText(result)).join("\n\n");
    return {
      content: [...(Array.isArray(e?.content) ? e.content : []), { type: "text", text: `\n\n${text}` }],
      structuredContent: e?.structuredContent,
    };
  }

  function outstanding(strong: unknown, ctx: JobContext, results: JobDelivery[] = deliveries(ctx)): JobDelivery[] {
    if (!results.length) return [];
    const { spans } = handoffsOf(entriesOf(ctx));
    const compaction = compactionOf(ctx);
    const stints = new Set(spans.filter((s) => s.end != null && sameModel(s.strong, strong)).map((s) => s.id));
    return results.filter((j) => (j.stint ? stints.has(j.stint) : false) && (!handed.has(j.launch) || handed.get(j.launch) === compaction));
  }

  function handOver(results: readonly JobDelivery[], ctx: JobContext): void {
    const fresh = results.filter((j) => !handed.has(j.launch)).map((j) => j.launch);
    if (!fresh.length) return;
    const compaction = compactionOf(ctx);
    for (const job of fresh) handed.set(job, compaction);
    log({ kind: "applied", mechanism: "bash-yield-handover", jobs: fresh, compaction });
  }

  function list(): TrackedJobSummary[] {
    const summaries: TrackedJobSummary[] = [];
    for (const [launch, result] of jobs) {
      const meta = commands.get(launch);
      summaries.push({
        launch,
        job: result?.job ?? meta?.job ?? 0,
        command: result?.command ?? meta?.command ?? "",
        status: result === null ? "running" : result.missing ? "missing" : "completed",
        result,
      });
    }
    return summaries;
  }

  function stop(launchOrJob: string | number): boolean {
    const targetLaunch =
      typeof launchOrJob === "number"
        ? [...commands.entries()].find(([, meta]) => meta.job === launchOrJob)?.[0]
        : launchOrJob;
    if (!targetLaunch) return false;
    const abortHook = activeAbortHooks.get(targetLaunch);
    if (!abortHook) return false;
    activeAbortHooks.delete(targetLaunch);
    abortHook();
    return true;
  }

  function dispose(): void {
    disposed = true;
    for (const timer of activeTimers) clock.clearTimeout(timer);
    activeTimers.clear();
    for (const abortHook of activeAbortHooks.values()) {
      try {
        abortHook();
      } catch {
        // Best-effort cleanup on disposal.
      }
    }
    activeAbortHooks.clear();
    reserved.clear();
  }

  return {
    execute,
    notices,
    deliveries,
    outstanding,
    handOver,
    restore,
    endBatch: () => reserved.clear(),
    list,
    stop,
    dispose,
  };
}
