/*
 * Ported from SoL-Pi v2 (v2/pi/extension.js createController, commit 79550de), MIT.
 * The host adapter (pi) owns transport, model switching and durable entry append;
 * the dsh plugin supplies a facade over ctx.llm / agent.model / Session events.
 */
import { createHash } from "node:crypto";
import { callCheap, parseReply, resolveCheapModel, resolveHandoffModel, resolveJudgeModel } from "./summarizer.js";
import type { CheapCallResult, ResolutionContext } from "./summarizer.js";
import { handoffsOf, modelRef, sameModel, entryKey, assistantEntryLookup } from "./session.js";
import { savingsOf } from "./savings.js";
import {
  CACHE_TTL_MS,
  carryUsd,
  cacheCold,
  compactionText,
  cutGate,
  cutPriceFloor,
  editedFiles,
  estTokens,
  failureLedger,
  fileKeepMaxChars,
  hasGpu,
  hasImage,
  keptUse,
  labeledTranscript,
  loopTurns,
  obj,
  planAnchor,
  prefixOf,
  pricesOf,
  recentImages,
  recentResults,
  rereadsPerCut,
  requestUsd,
  retouchShare,
  runStats,
  scanEvents,
  SUMMARY_ONLY_SYSTEM,
  SUMMARY_SYSTEM,
  tailOf,
  tailOptions,
  tailPriceUsd,
  tok,
  toolCallsOf,
  tsOf,
  turnSpan,
  textOf,
} from "./policy.js";
import {
  CLAUDE_RETURN_INSTRUCTIONS,
  CHEAP_NOTE,
  HANDBACK_NOTE_SYSTEM,
  imageRule,
  JUDGE_IMAGES,
  JUDGE_INSTRUCTIONS,
  MEASURED_CHEAP_NOTE,
  measuredInstructions,
  NO_NOTE,
  NOTE_HEAD,
  NOTE_IMAGES,
  parseDecision,
  QUALITY_RULE,
  RETURN_INSTRUCTIONS,
  REVIEW_NOTE,
} from "./instructions.js";
import type { ModelRecord, ModelRegistryLike } from "./summarizer.js";

export {
  CLAUDE_RETURN_INSTRUCTIONS,
  CHEAP_NOTE,
  HANDBACK_NOTE_SYSTEM,
  JUDGE_INSTRUCTIONS,
  MEASURED_CHEAP_NOTE,
  NO_NOTE,
  NOTE_HEAD,
  QUALITY_RULE,
  RETURN_INSTRUCTIONS,
  REVIEW_NOTE,
  SUMMARY_ONLY_SYSTEM,
  SUMMARY_SYSTEM,
} from "./instructions.js";
export { measuredInstructions, parseDecision } from "./instructions.js";

const LOG = "sol-pi-v2";
const RETRY = "solpi-retry";

export interface ControllerCtx extends ResolutionContext {
  model?: ModelRecord | null;
  modelRegistry?: ModelRegistryLike | null;
  cwd?: string;
  mode?: string;
  ui?: {
    notify?: (message: string, level?: string) => void;
    setStatus?: (key: string, text: string) => void;
  };
  sessionManager?: {
    getBranch?: () => any[];
    getEntries?: () => any[];
    buildSessionProjection?: () => { messages?: any[]; entries?: any[] } | undefined;
  };
  llm?: any;
  get?: (name: string) => unknown;
}

export interface PiHost {
  appendEntry(customType: string, data: unknown): unknown;
  setModel?(model: ModelRecord): Promise<boolean | void> | boolean | void;
  getThinkingLevel?(): string | undefined;
  setThinkingLevel?(level: string): void;
  sendUserMessage?(content: string, options?: unknown): void;
}

export interface JobsPort {
  execute?(def: any, id: any, params: any, signal: any, ctx: any): Promise<any>;
  notices?(e: any, ctx: any): any;
  deliveries(ctx: any): any[];
  outstanding(strong: any, ctx: any, deliveries?: any[]): any[];
  handOver(results: any[], ctx: any): void;
  restore?(ctx: any): void;
  endBatch?(): void;
}

const NO_JOBS: JobsPort = {
  deliveries: () => [],
  outstanding: () => [],
  handOver: () => {},
};

export interface ControllerOptions {
  now?: () => number;
  callCheap?: (
    ctx: any,
    model: ModelRecord,
    args: any,
    sleep?: (ms: number) => Promise<void>,
  ) => Promise<CheapCallResult>;
  gpu?: boolean;
  yieldMs?: number;
  liveJobs?: any;
  jobs?: JobsPort;
  bashDisabled?: boolean | (() => boolean);
}

const lastIndex = (a: readonly any[], f: (x: any) => boolean): number => {
  for (let i = a.length - 1; i >= 0; i--) if (f(a[i])) return i;
  return -1;
};
const fingerprint = (messages: unknown): string =>
  createHash("sha256").update(JSON.stringify(messages)).digest("hex");
const addUsage = (a: any, b: any): any => {
  if (!obj(b)) return a;
  const o: any = { ...(a || {}) };
  for (const [k, v] of Object.entries(b))
    o[k] = typeof v === "number" ? (Number(o[k]) || 0) + v : obj(v) ? addUsage(o[k], v) : v;
  return o;
};

const HANDOFF = "handoff";
const HANDBACK = "handback";
const JUDGE_FIRST = 10;
const JUDGE_EVERY = 10;
const TASK_CHARS = 6000;
const TRAJ_STEPS = 80;
const TRAJ_CHARS = 40000;
const clipText = (t: string, h: number, tail: number): string =>
  t.length <= h + tail + 40 ? t : `${t.slice(0, h)}\n[... ${t.length - h - tail} chars omitted ...]\n${t.slice(-tail)}`;
const isClaude = (m: any): boolean => m?.api === "anthropic-messages";

export function createController(pi: PiHost, opts: ControllerOptions = {}) {
  const now = opts.now ?? (() => Date.now());
  const call = opts.callCheap ?? callCheap;
  const bashDisabled = (): boolean =>
    typeof opts.bashDisabled === "function" ? opts.bashDisabled() : opts.bashDisabled === true;
  const state: any = {
    want: null,
    main: null,
    pending: null,
    retryAfter: -Infinity,
    restored: false,
    epoch: 0,
    cuts: 0,
    summaryOut: [],
    unbilled: null,
    bashDisabled: bashDisabled(),
  };
  const s = state;
  const gpu = opts.gpu ?? hasGpu();
  const measured = (): boolean => gpu || !!s.sawImage;
  const version = (): string => "sol-pi-v2";
  const warned = new Set<string>();
  const owner = (ctx: ControllerCtx): ResolutionContext =>
    s.main ? { model: s.main, modelRegistry: ctx.modelRegistry, modelOverrides: ctx.modelOverrides } : ctx;
  const jobs: JobsPort = opts.jobs ?? NO_JOBS;

  function configure(ctx: ControllerCtx): void {
    s.api ??= ctx?.model?.api;
    for (const [role, resolve] of [
      ["HANDOFF", resolveHandoffModel],
      ["JUDGE", resolveJudgeModel],
      ["SUMMARY", resolveCheapModel],
    ] as const) {
      const variable = `SOLPI_${role}_MODEL`;
      const keyName = role.toLowerCase() as "handoff" | "judge" | "summary";
      const model = ctx.modelOverrides?.[keyName] || process.env[variable];
      const key = `${variable}=${model}`;
      if (!model || !ctx?.modelRegistry || warned.has(key) || resolve(owner(ctx))) continue;
      warned.add(key);
      log({ kind: "decision", mechanism: "model-override", variable, model, error: "model_not_found" });
      if (ctx.mode === "tui")
        ctx.ui?.notify?.(
          `SoL-Pi · ${variable}=${model} did not resolve; this role behaves as if no cheaper model is available.`,
          "warning",
        );
    }
  }
  const entriesOf = (ctx: ControllerCtx): any[] => ctx?.sessionManager?.getBranch?.() ?? [];
  const findModel = (ctx: ControllerCtx, ref: any): ModelRecord | undefined =>
    (ref && (ctx.modelRegistry?.find?.(ref.provider, ref.id) ?? undefined)) || undefined;

  function restoreHandoff(ctx: ControllerCtx): void {
    if (s.handoffRestored) return;
    s.handoffRestored = true;
    const entries = entriesOf(ctx);
    if (
      entries.some(
        (e) =>
          ((e.type === "custom" && e.customType === LOG) || e.type === "sol-pi/v2") &&
          e.data?.mechanism === "measured-work" &&
          e.data.reason === "image",
      )
    )
      s.sawImage = true;
    const { active } = handoffsOf(entries);
    if (active && sameModel(ctx.model, active.cheap)) {
      s.main = findModel(ctx, active.strong) ?? null;
      if (s.main) {
        s.api = s.main.api;
        s.strongLevel = entries[active.start]?.data?.strongLevel;
      }
    }
  }

  function modelSelected(e: any): boolean {
    if (e.source === "restore") return false;
    if (e.source === "set" && sameModel(s.moving, e.model)) {
      s.moving = null;
      return false;
    }
    s.manual = e.model;
    if (s.main)
      log({
        kind: "decision",
        mechanism: "momentum-switch",
        reason: "manual-model-change",
        to: `${e.model.provider}/${e.model.id}`,
      });
    s.main = null;
    s.want = null;
    s.calls = 0;
    s.judgedAt = null;
    s.epoch = (s.epoch ?? 0) + 1;
    s.api = e.model?.api;
    log({ kind: "decision", mechanism: "model-selection", model: modelRef(e.model), epoch: s.epoch });
    return true;
  }

  const log = (data: Record<string, unknown>): boolean => {
    if (!s.closed)
      try {
        pi.appendEntry(LOG, { version: version(), ...data });
        return true;
      } catch {
        return false;
      }
    return false;
  };
  function warnOnce(ctx: ControllerCtx | undefined, mechanism: string, message: string, reason?: string): void {
    if (!ctx || s.closed || warned.has(mechanism)) return;
    warned.add(mechanism);
    if (
      (ctx.sessionManager?.getEntries?.() ?? entriesOf(ctx)).some(
        (e) =>
          ((e.customType === LOG || e.type === "sol-pi/v2")) &&
          e.data?.mechanism === mechanism,
      )
    )
      return;
    log({ kind: "decision", mechanism, reason: reason ?? message });
    if (ctx.mode === "tui") ctx.ui?.notify?.(`SoL-Pi · ${message}`, "warning");
  }

  const money = (value: number): string => `~$${value.toFixed(2)}`;
  function status(ctx: ControllerCtx): void {
    if (ctx?.mode !== "tui") return;
    const estimate = savingsOf(entriesOf(ctx), ctx.modelRegistry as any);
    ctx.ui?.setStatus?.(
      "sol-pi-savings",
      `⚡ SoL-Pi · ${ctx.model?.name ?? ctx.model?.id} · ${money(estimate.total)} saved`,
    );
  }
  async function showSwitch(ctx: ControllerCtx, back: boolean): Promise<void> {
    if (ctx?.mode !== "tui") return;
    const epoch = s.epoch;
    if (back)
      await handBackView(
        {
          messages: (
            ctx.sessionManager?.buildSessionProjection?.()?.messages ??
            branchOf(ctx).map((x) => x.m)
          ).filter((m: any) => m.role !== "system"),
        },
        ctx,
        false,
      );
    if (s.closed || s.epoch !== epoch) return;
    const estimate = savingsOf(entriesOf(ctx), ctx.modelRegistry as any);
    const name = ctx.model?.name ?? ctx.model?.id;
    ctx.ui?.notify?.(
      back
        ? `⚡ SoL-Pi · back on ${name}\nMoney saved · ${money(estimate.stints.at(-1)?.saved ?? 0)} (this stint) · ${money(estimate.total)} (this session)`
        : `⚡ SoL-Pi · handed to ${name}`,
      "info",
    );
    status(ctx);
  }

  function restore(ctx: ControllerCtx): void {
    if (s.restored) return;
    s.restored = true;
    for (const e of ctx?.sessionManager?.getBranch?.() ?? []) {
      if (
        ((e?.type === "custom" && e.customType === RETRY) ||
          e?.type === "solpi-retry" ||
          e?.type === "sol-pi/v2-retry") &&
        Number.isFinite(e.data?.after)
      )
        s.retryAfter = e.data.after;
      if (e?.type === "compaction" && e.details?.solpi) s.cuts += 1;
      if (e?.type === "compaction/summary" && e.data?.details?.solpi) s.cuts += 1;
    }
  }

  function restoreCadence(ctx: ControllerCtx): void {
    if (s.cadenceRestored || !ctx?.model) return;
    s.cadenceRestored = true;
    const strong = s.main ?? ctx.model;
    const entries = entriesOf(ctx);
    const { active } = handoffsOf(entries);
    const selected = lastIndex(
      entries,
      (e) =>
        ((e.type === "custom" && e.customType === LOG) || e.type === "sol-pi/v2") &&
        e.data?.mechanism === "model-selection",
    );
    s.epoch = selected < 0 ? 0 : entries[selected]!.data.epoch;
    const current = entries.slice(Math.max(0, selected));
    s.calls = current.filter(
      (e) => e.type === "message" && e.message?.role === "assistant" && sameModel(e.message, strong),
    ).length;
    if (s.main && active)
      s.calls = entries[active.start]!.data.forwardCalls ?? Math.max(0, s.calls - 1);
    else if (isClaude(strong) && selected < 0) s.calls = 0;
    const relevant = (e: any, model: any): boolean =>
      ((e.type === "custom" && e.customType === LOG) || e.type === "sol-pi/v2") &&
      !e.data?.stale &&
      (e.data?.epoch == null || e.data.epoch === s.epoch) &&
      (!e.data?.model || sameModel(e.data.model, model));
    let at: number | null = null;
    for (const e of current)
      if (relevant(e, strong) && e.data?.mechanism === "handoff-judge" && Number.isFinite(e.data.calls))
        at = e.data.calls;
    if (at != null && at <= s.calls) s.judgedAt = at;
    if (s.main && active) {
      s.backCalls = 1 + active.keys.size;
      for (const e of entries.slice(active.start + 1))
        if (relevant(e, active.cheap) && e.data?.mechanism === "handback-judge") {
          if (Number.isFinite(e.data.calls) && e.data.calls <= s.backCalls) s.backJudgedAt = e.data.calls;
          s.want = e.data.handback !== false ? HANDBACK : null;
        }
    }
  }

  const branchOf = (ctx: ControllerCtx): { id: any; m: any }[] =>
    (ctx?.sessionManager?.getBranch?.() ?? [])
      .filter((e) => e?.type === "message" && obj(e.message))
      .map((e) => ({ id: e.id ?? e.seq, m: e.message }));
  const requestsSoFar = (branch: { m: any }[]): number =>
    Math.max(1, branch.filter((x) => x.m.role === "assistant").length);

  function keptState(ctx: ControllerCtx, firstKeptId: any, maxChars: number, stats: any) {
    const branch = branchOf(ctx);
    const cut = branch.findIndex((x) => x.id === firstKeptId);
    const before = (cut >= 0 ? branch.slice(0, cut) : branch).map((x) => x.m);
    const cwd = ctx?.cwd || process.cwd();
    const events = scanEvents(before);
    let budget = maxChars;
    const fit = <T>(items: T[], size: (it: T) => number): T[] => {
      const out: T[] = [];
      for (const it of items) {
        const n = size(it);
        if (out.length && n > budget) break;
        budget -= n;
        out.push(it);
      }
      return out;
    };
    const failures = fit(
      [...failureLedger(events).values()]
        .sort((a, b) => b.seq - a.seq)
        .map((e) => ({ command: e.command, tail: tailOf(e.result_text, stats.resultChars) })),
      (f) => f.tail.length,
    );
    const results = fit(
      recentResults(events, { tailChars: stats.resultChars }).reverse(),
      (r) => r.tail.length,
    ).reverse();
    let fbudget = maxChars;
    const files = editedFiles(before, 0, before.length - 1, cwd).map((f: any) => {
      if (typeof f.text === "string" && Buffer.byteLength(f.text) <= fbudget) {
        fbudget -= f.text.length;
        return { path: f.path, text: f.text };
      }
      if (f.text == null)
        warnOnce(ctx, "file-content-skipped", "No confirmed file contents; compaction keeps the path only.");
      return { path: f.path, text: null };
    });
    const users = branch
      .slice(0, cut >= 0 ? cut : branch.length)
      .flatMap((x, at) =>
        x.m.role === "user" && textOfSafe(x.m) ? [{ at, text: textOfSafe(x.m) }] : [],
      );
    return { users, failures, results, files };
  }
  const textOfSafe = (m: any): string =>
    typeof m?.content === "string"
      ? m.content
      : Array.isArray(m?.content)
        ? m.content.map((b: any) => (b?.type === "text" ? b.text : "")).filter(Boolean).join("\n")
        : "";

  const lifeOf = (ctx: ControllerCtx, branch: { m: any }[]): number => {
    const entries = ctx?.sessionManager?.getBranch?.() ?? [];
    const c = entries.map((e) => e?.type).lastIndexOf("compaction");
    const life =
      c < 0
        ? Infinity
        : entries
            .slice(c + 1)
            .filter((e) => e?.type === "message" && e.message?.role === "assistant").length;
    return Math.min(requestsSoFar(branch), Math.max(1, life));
  };
  const keepChars = (ctx: ControllerCtx, stats: any, P: any, S: number, branch: { m: any }[]): number => {
    const cwd = ctx?.cwd || "/";
    return fileKeepMaxChars({
      p: keptUse(ctx?.sessionManager?.getBranch?.() ?? [], cwd) ?? retouchShare(branch.map((x) => x.m), cwd),
      remaining: lifeOf(ctx, branch),
      S,
      stats,
      P,
    });
  };
  const verbatimPaths = (kept: any): string[] =>
    kept.files.filter((f: any) => f.text != null).map((f: any) => f.path);
  const statsOf = (ctx: ControllerCtx, msgs: any[]): any => ({
    ...runStats(msgs),
    rereads: rereadsPerCut(ctx?.sessionManager?.getBranch?.() ?? [], ctx?.cwd || "/"),
  });

  function measure(flat: any[]): any {
    const msgs = flat.map((x) => x.m);
    const cIdx = lastIndex(msgs, (m) => m.role === "compactionSummary");
    const tCut = cIdx >= 0 ? tsOf(msgs[cIdx]) : -Infinity;
    const fresh = msgs
      .map((m, i) => i)
      .filter((i) => msgs[i].role === "assistant" && tsOf(msgs[i]) > tCut && prefixOf(msgs[i]) !== null);
    if (!fresh.length) return null;
    const f0 = fresh[0]!;
    const fN = fresh[fresh.length - 1]!;
    const H = Math.max(0, prefixOf(msgs[f0])! - estTokens(msgs.slice(0, f0)));
    const C = prefixOf(msgs[fN])! + (Number(msgs[fN].usage.output) || 0) + estTokens(msgs.slice(fN + 1));
    const scale = Math.max(0, C - H) / Math.max(1, estTokens(msgs));
    return {
      msgs,
      cIdx,
      tCut,
      H,
      C,
      size: (a: number, b: number) => scale * estTokens(msgs.slice(a, b + 1)),
      scale,
    };
  }

  function detect(ctx: ControllerCtx, flat: any[], P: any, cheap: any, cold = false): void {
    const z = measure(flat);
    if (!z) return;
    const { msgs, cIdx, tCut, H, C, size, scale } = z;
    const lastA = lastIndex(msgs, (m: any) => m.role === "assistant");
    if (lastA < 2 || msgs[msgs.length - 1]?.role !== "toolResult") return;
    const events = scanEvents(msgs);
    if (events.some((e) => e.index === lastA && e.failed) || msgs.slice(lastA + 1).some((m: any) => m.isError))
      return;
    const stats = statsOf(ctx, msgs);
    const carry = carryUsd(msgs, P, Math.max(tCut, s.retryAfter));
    if (carry < cutPriceFloor(stats, P)) return;
    const kb = lastA - 1;
    const lower = Math.max(cIdx, 0);
    if (msgs[kb]?.role !== "toolResult" || kb <= lower + 1) return;
    const trigger = events.some((e) => e.index === lastA && e.kind && !e.failed) ? "check" : "priced";
    const options = tailOptions(msgs, lower, kb, loopTurns(msgs, events, lower, kb));
    const branch = branchOf(ctx);
    const remaining = requestsSoFar(branch);
    const firstKeptOf = (o: any): any => flat[o.k + 1]?.id;
    const longest = options[options.length - 1]!;
    const kept = keptState(
      ctx,
      firstKeptOf(options[0]),
      keepChars(ctx, stats, P, size(longest.k + 1, msgs.length - 1), branch),
      stats,
    );
    const sumOut = s.summaryOut.length
      ? s.summaryOut.reduce((a: number, b: number) => a + b, 0) / s.summaryOut.length
      : stats.out;
    const sumTok = sumOut + tok(compactionText({ ...kept, summary: "" }).length);
    const maxChars = 4 * Math.floor((Number(cheap.contextWindow) || 128000) / 2);
    const SP = pricesOf(cheap.cost);
    let pick: any = null;
    let g: any = null;
    for (const o of [...options].reverse()) {
      const gross = size(0, o.k);
      const S = sumTok + (C - H - gross);
      const inTok = Math.min(tok(SUMMARY_SYSTEM.length) + estTokens(msgs.slice(0, o.k + 1)), maxChars / 4);
      g = cutGate({
        X: gross - sumTok,
        S,
        remaining,
        cold,
        summaryInTokens: inTok,
        summaryOutTokens: sumOut,
        stats,
        P,
        SP,
        carryUsd: carry + tailPriceUsd(o.tokens * scale, trigger === "priced", P, stats.rereads),
        replanUsd: trigger === "priced" ? requestUsd(S, stats, P) : 0,
      });
      if (g.pays) {
        pick = o;
        break;
      }
    }
    if (!pick || !firstKeptOf(pick)) return;
    const idxs: number[] = [];
    for (let i = 0; i <= pick.k; i++) idxs.push(i);
    const priorMsgs = msgs.map((m: any, i: number) =>
      i === cIdx && flat[i].entry?.details?.solpi?.summary
        ? { ...m, summary: flat[i].entry.details.solpi.summary }
        : m,
    );
    const sin = labeledTranscript(priorMsgs, idxs, maxChars);
    const p: any = {
      firstKeptId: firstKeptOf(pick),
      compactionId: cIdx >= 0 ? flat[cIdx].id : null,
      trigger,
      gate: g,
      tailTurns: pick.turns,
      turns: sin.turns.map((t) => ({ n: t.n, id: toolCallsOf(msgs[t.index])[0]?.id })),
      result: null,
    };
    p.promise = Promise.resolve()
      .then(() => call(ctx, cheap, { system: SUMMARY_SYSTEM, user: sin.text, purpose: "sol-pi-summary" }))
      .then(
        (r: any) => {
          p.result = r || { ok: false, error: "no_result" };
        },
        (e: any) => {
          p.result = { ok: false, error: "exception", detail: String(e?.message ?? e).slice(0, 200) };
        },
      );
    s.pending = p;
  }

  function fail(flat: any[], reason: string, usage: any, extra: any = {}): any[] {
    s.retryAfter = tsOf(flat[lastIndex(flat, (x) => x.m.role === "assistant")]?.m) || now();
    s.unbilled = addUsage(s.unbilled, usage);
    return [
      {
        type: "custom",
        customType: RETRY,
        data: { after: s.retryAfter, reason, version: version(), usage: usage ?? null, ...extra },
      },
    ];
  }
  const billed = (usage: any): any => {
    const u = addUsage(s.unbilled, usage);
    s.unbilled = null;
    return u ? { usage: u } : {};
  };

  function apply(ctx: ControllerCtx, flat: any[], P: any, cheap: any, cold = false): any[] {
    const p = s.pending;
    s.pending = null;
    const r = p.result;
    const parsed = r.ok ? parseReply(r.text) : null;
    if (!parsed || parsed.decision !== "cut" || !/\w/.test(parsed.summary)) {
      return fail(
        flat,
        r.ok ? (parsed?.decision === "decline" ? "declined" : "unparsable") : `summary_failed:${r.error}`,
        r.usage,
        { detail: r.detail ?? parsed?.reason ?? null },
      );
    }
    const z = measure(flat);
    const cIdx = lastIndex(flat, (x) => x.m.role === "compactionSummary");
    const kp = flat.findIndex((x) => x.id === p.firstKeptId);
    if (!z || (cIdx >= 0 ? flat[cIdx]!.id : null) !== p.compactionId || kp < 2) {
      s.unbilled = addUsage(s.unbilled, r.usage);
      return [];
    }
    const { msgs, H, C, size } = z;
    const k = kp - 1;
    const stats = statsOf(ctx, msgs);
    const branch = branchOf(ctx);
    const remaining = requestsSoFar(branch);
    const kept = keptState(ctx, p.firstKeptId, keepChars(ctx, stats, P, size(kp, msgs.length - 1), branch), stats);
    const plan = (turns: any[]) => {
      const first = turns.length ? Math.min(...turns.map((t) => t.a)) : kp;
      const omit: number[] = [];
      for (let i = first; i <= k; i++)
        if (
          ["assistant", "toolResult"].includes(msgs[i].role) &&
          !turns.some((t) => i >= t.a && i <= t.end)
        )
          omit.push(i);
      const text = compactionText({
        ...kept,
        users: kept.users.filter((u) => u.at < flat[first].at),
        summary: parsed.summary,
        keptTurns: turns.length,
      });
      const X = size(0, first - 1) + omit.reduce((a, i) => a + size(i, i), 0) - tok(text.length);
      const S = C - H - X;
      return {
        first,
        omit,
        text,
        g: cutGate({
          X,
          S,
          remaining,
          cold,
          summaryInTokens: 0,
          stats,
          P,
          SP: pricesOf(cheap.cost),
          replanUsd: p.trigger === "priced" ? requestUsd(S, stats, P) : 0,
        }),
      };
    };
    const byN = new Map(p.turns.map((t: any) => [t.n, t.id]));
    const anchor = planAnchor(msgs, Math.max(cIdx, 0), k);
    const replanUsd = requestUsd(plan([]).g.S ?? 0, stats, P);
    const life = lifeOf(ctx, branch);
    const turns: any[] = [];
    for (const id of [anchor?.id, ...parsed.keep.map((n) => byN.get(n))]) {
      if (!id || turns.some((t) => t.id === id)) continue;
      const a = msgs.findIndex((m: any) => toolCallsOf(m).some((b: any) => b.id === id));
      if (a <= Math.max(cIdx, 0) || a > k) continue;
      const end = turnSpan(msgs, a, k);
      if (end - a !== toolCallsOf(msgs[a]).length) continue;
      if (
        id === anchor?.id &&
        size(a, end) * (P.write - P.read + P.read * life) > replanUsd
      )
        continue;
      if (plan([...turns, { id, a, end }]).g.pays) turns.push({ id, a, end });
    }
    const fin = plan(turns);
    if (!fin.g.pays) return fail(flat, "summary_ready_cut_not_paying", r.usage, { gate: fin.g });
    s.cuts += 1;
    if (Number.isFinite(r.usage?.output)) s.summaryOut.push(r.usage.output);
    const info = {
      cut_no: s.cuts,
      trigger: p.trigger,
      tail_turns: p.tailTurns,
      kept_turns: turns.length,
      omitted: fin.omit.length,
      users_kept: kept.users.filter((u) => u.at < flat[fin.first].at).length,
      files_verbatim: verbatimPaths(kept).length,
      files_pointer: kept.files.filter((f: any) => f.text == null).length,
      failures_kept: kept.failures.length,
      results_kept: kept.results.length,
      cheap_model: `${cheap.provider}/${cheap.id}`,
      gate: fin.g,
      gate_at_request: p.gate,
    };
    return [
      {
        type: "compaction",
        summary: fin.text,
        firstKeptEntryId: flat[fin.first].id,
        details: { solpi: { version: version(), summary: parsed.summary, files: verbatimPaths(kept), ...info } },
        ...billed(r.usage),
      },
      ...fin.omit.map((i) => ({ type: "context_edit", targetId: flat[i].id, replacement: null })),
      {
        type: "custom",
        customType: LOG,
        data: { kind: "applied", mechanism: "priced-compaction", version: version(), ...info },
      },
    ];
  }

  async function onTurnEnd(event: any, ctx: ControllerCtx): Promise<any> {
    configure(ctx);
    if (s.api === "openai-responses") return undefined;
    try {
      const ents = event?.context?.contextEntries;
      if (!Array.isArray(ents) || event.outcome !== "completed") return undefined;
      restore(ctx);
      const P = pricesOf(ctx?.model?.cost);
      const cheap = P.read > 0 ? resolveCheapModel(owner(ctx)) : null;
      const summaryOverride = ctx.modelOverrides?.summary || process.env.SOLPI_SUMMARY_MODEL;
      if (!cheap || (!summaryOverride && sameModel(cheap, ctx.model))) return undefined;
      const at = new Map(
        (ctx?.sessionManager?.getBranch?.() ?? [])
          .filter((e) => e?.type === "message")
          .map((e, i) => [e.id ?? e.seq, i]),
      );
      const flat: any[] = [];
      for (const pe of ents)
        for (const m of pe?.messages ?? [])
          if (obj(m))
            flat.push({
              id: pe.sourceEntry?.id ?? pe.sourceEntry?.seq,
              entry: pe.sourceEntry,
              m,
              at: at.get(pe.sourceEntry?.id ?? pe.sourceEntry?.seq) ?? Infinity,
            });
      let out: any[] = [];
      const cold = cacheCold(branchOf(ctx).map((x) => x.m));
      if (cold && !s.pending) detect(ctx, flat, P, cheap, true);
      if (cold && s.pending) await s.pending.promise;
      if (s.closed) return undefined;
      if (s.pending?.result) out = apply(ctx, flat, P, cheap, cold);
      else if (!s.pending && !cold) detect(ctx, flat, P, cheap);
      return out.length ? { entries: [...(Array.isArray(event.entries) ? event.entries : []), ...out] } : undefined;
    } catch (e: any) {
      log({
        kind: "decision",
        mechanism: "priced-compaction",
        outcome: "internal_error_no_change",
        error: String(e?.message ?? e).slice(0, 200),
      });
      return undefined;
    }
  }

  async function onBeforeCompact(event: any, ctx: ControllerCtx): Promise<any> {
    configure(ctx);
    try {
      const prep = event?.preparation;
      const cheap = prep?.firstKeptEntryId ? resolveCheapModel(owner(ctx)) ?? ctx?.model : null;
      if (!cheap) return undefined;
      const branch = branchOf(ctx);
      const prevOwn = [...(ctx?.sessionManager?.getBranch?.() ?? [])]
        .reverse()
        .find((e) => e?.type === "compaction")?.details?.solpi?.summary;
      const prior = prevOwn ?? prep.previousSummary;
      const msgs = [
        ...(prior ? [{ role: "compactionSummary", summary: prior }] : []),
        ...(prep.messagesToSummarize ?? []),
        ...(prep.turnPrefixMessages ?? []),
      ];
      const sin = labeledTranscript(
        msgs,
        msgs.map((_, i) => i),
        4 * Math.floor((Number(cheap.contextWindow) || 128000) / 2),
      );
      const user =
        (event.customInstructions
          ? `[The user's instructions for this compaction]\n${event.customInstructions}\n\n`
          : "") + sin.text;
      const r = await call(ctx, cheap, { system: SUMMARY_ONLY_SYSTEM, user, signal: event.signal, purpose: "sol-pi-summary" });
      if (s.closed) return undefined;
      const parsed = r.ok ? parseReply(r.text ?? "") : null;
      const P = pricesOf(ctx?.model?.cost);
      const stats = runStats(msgs);
      const kept =
        parsed && /\w/.test(parsed.summary)
          ? keptState(
              ctx,
              prep.firstKeptEntryId,
              keepChars(ctx, stats, P, Number(prep.settings?.keepRecentTokens) || 0, branch),
              stats,
            )
          : null;
      if (
        !kept ||
        tok(kept.users.reduce((a: number, u: any) => a + u.text.length, 0)) >
          (Number(ctx?.model?.contextWindow) || Infinity) / 2
      ) {
        s.unbilled = addUsage(s.unbilled, r.usage);
        log({
          kind: "decision",
          mechanism: "priced-compaction",
          outcome: "pi_compaction_left_to_pi",
          reason: event.reason ?? null,
          error: r.error ?? null,
          usage: r.usage ?? null,
        });
        return undefined;
      }
      const info = {
        reason: event.reason ?? null,
        users_kept: kept.users.length,
        cheap_model: `${cheap.provider}/${cheap.id}`,
      };
      log({ kind: "applied", mechanism: "pi-compaction-cheap-summary", ...info });
      return {
        compaction: {
          summary: compactionText({ ...kept, summary: parsed!.summary }),
          firstKeptEntryId: prep.firstKeptEntryId,
          tokensBefore: prep.tokensBefore,
          details: {
            solpi: { version: version(), summary: parsed!.summary, files: verbatimPaths(kept), ...info },
          },
          ...billed(r.usage),
        },
      };
    } catch (e: any) {
      log({
        kind: "decision",
        mechanism: "priced-compaction",
        outcome: "internal_error_no_change",
        error: String(e?.message ?? e).slice(0, 200),
      });
      return undefined;
    }
  }

  function maybeJudge(ctx: ControllerCtx, event: any): void {
    configure(ctx);
    if (event?.message?.role !== "assistant") return;
    const back = !!s.main;
    const key = back ? HANDBACK : HANDOFF;
    const n = back ? (s.backCalls = (s.backCalls ?? 0) + 1) : (s.calls = (s.calls ?? 0) + 1);
    const last = back ? s.backJudgedAt : s.judgedAt;
    if (s.judging === s.epoch || s.want || n < JUDGE_FIRST || (last != null && n - last < JUDGE_EVERY))
      return;
    if (!back && !resolveHandoffModel(ctx)) return;
    const judge = resolveJudgeModel(owner(ctx));
    if (!judge) return;
    const task = branchOf(ctx).find((x) => x.m.role === "user" && textOfSafe(x.m))?.m;
    const msgs: any[] = [];
    for (const pe of event?.context?.contextEntries ?? [])
      for (const m of pe?.messages ?? []) if (obj(m)) msgs.push(m);
    const idx = msgs.map((_, i) => i).slice(-TRAJ_STEPS);
    const images = judge.input?.includes("image")
      ? recentImages(idx.map((i) => msgs[i]), JUDGE_IMAGES)
      : [];
    const user =
      `TASK GIVEN TO THE AGENT:\n${task ? clipText(textOfSafe(task), TASK_CHARS - 1500, 1500) : "(task prompt not found)"}\n\n` +
      `RECENT TRAJECTORY (oldest first):\n${labeledTranscript(msgs, idx, TRAJ_CHARS).text || "(no steps yet)"}\n\n${
        images.length ? `${imageRule(back, images.length)}\n\n` : ""
      }Decide now.`;
    s.judging = s.epoch;
    if (back) s.backJudgedAt = n;
    else s.judgedAt = n;
    const epoch = s.epoch;
    const model = modelRef(ctx.model);
    const stale = (): boolean =>
      s.epoch !== epoch || !sameModel(ctx.model, model) || !!s.main !== back;
    const base = back
      ? isClaude(s.main)
        ? CLAUDE_RETURN_INSTRUCTIONS
        : RETURN_INSTRUCTIONS
      : JUDGE_INSTRUCTIONS;
    const system = measured() ? measuredInstructions(base) : base;
    Promise.resolve()
      .then(() =>
        call(ctx, judge, { system, user, maxTokens: 4000, purpose: "sol-pi-judge", ...(images.length ? { images } : {}) }),
      )
      .then(
        (r) => {
          s.unbilled = addUsage(s.unbilled, r?.usage);
          const d = r?.ok ? parseDecision((r.text ?? "") as string, key) : null;
          const st = stale();
          log({
            kind: "decision",
            mechanism: `${key}-judge`,
            calls: n,
            model,
            epoch,
            stale: st,
            [key]: d?.[key] ?? null,
            phase: d?.phase ?? null,
            reason: d?.reason ?? null,
            error: r?.ok ? (d ? null : "unparsable") : r?.error ?? "no_result",
            judge: `${judge.provider}/${judge.id}`,
            usage: r?.usage ?? null,
            ...(images.length ? { images: images.length } : {}),
          });
          if (!st && (d?.[key] || (back && !d))) s.want = key;
        },
        (e) => {
          log({
            kind: "decision",
            mechanism: `${key}-judge`,
            calls: n,
            model,
            epoch,
            stale: stale(),
            [key]: null,
            error: String(e?.message ?? e).slice(0, 200),
            judge: `${judge.provider}/${judge.id}`,
            usage: null,
          });
          if (!stale() && back) s.want = HANDBACK;
        },
      )
      .catch(() => {})
      .finally(() => {
        if (s.judging === epoch) s.judging = null;
      });
  }

  async function moveTo(ctx: ControllerCtx, model: any, reason: string, from?: any): Promise<boolean> {
    const epoch = s.epoch;
    s.moving = model;
    try {
      if ((await Promise.resolve(pi.setModel?.(model))) === false) return false;
    } catch {
      return false;
    } finally {
      s.moving = null;
      while (
        !s.closed &&
        epoch !== s.epoch &&
        s.manual &&
        sameModel(ctx.model, model) &&
        !sameModel(model, s.manual)
      ) {
        model = s.moving = s.manual;
        try {
          if (await pi.setModel?.(model)) continue;
        } catch {
          // fall through to warning
        } finally {
          s.moving = null;
        }
        warnOnce(
          ctx,
          "model-restore-failed",
          "Pi could not restore your selected model after a delayed switch.",
        );
        break;
      }
    }
    if (s.closed || epoch !== s.epoch || !sameModel(ctx.model, model)) return false;
    if (
      !from &&
      measured() &&
      s.strongLevel &&
      typeof pi.setThinkingLevel === "function" &&
      pi.getThinkingLevel?.() !== s.strongLevel
    )
      pi.setThinkingLevel(s.strongLevel);
    s.main = from ?? null;
    s.want = null;
    if (from) {
      s.backCalls = 0;
      s.backJudgedAt = null;
      s.noted = false;
    }
    log({
      kind: "applied",
      mechanism: "momentum-switch",
      reason,
      to: `${model.provider}/${model.id}`,
      ...(from
        ? {
            strong: modelRef(from),
            strongLevel: s.strongLevel,
            cheap: modelRef(model),
            forwardCalls: s.calls ?? 0,
          }
        : {}),
    });
    await showSwitch(ctx, !from);
    return true;
  }

  function noteImages(event: any): void {
    if (s.sawImage) return;
    const msgs: any[] = [];
    for (const pe of event?.context?.contextEntries ?? [])
      for (const m of pe?.messages ?? []) if (obj(m)) msgs.push(m);
    if (hasImage(msgs)) {
      s.sawImage = true;
      log({ kind: "applied", mechanism: "measured-work", reason: "image" });
    }
  }

  async function switchAtTurnEnd(ctx: ControllerCtx, event: any): Promise<any> {
    const want = s.want;
    if (!ctx?.model) return undefined;
    if (!s.main) s.strongLevel = pi.getThinkingLevel?.() ?? s.strongLevel;
    if (want === HANDOFF && !s.main) {
      s.want = null;
      const cheap = resolveHandoffModel(ctx);
      const main = ctx.model;
      if (cheap) await moveTo(ctx, cheap, HANDOFF, main);
      return undefined;
    }
    const ended = event?.message?.role === "assistant" && !toolCallsOf(event.message).length;
    const review =
      measured() &&
      !!s.main &&
      ended &&
      event.message.stopReason === "stop" &&
      typeof pi.sendUserMessage === "function";
    const reason =
      want === HANDBACK
        ? HANDBACK
        : review || (isClaude(s.main) && ended)
          ? "cheap_model_ended_turn"
          : null;
    if (!s.main || !reason || (await moveTo(ctx, s.main, reason)) === false || !review)
      return undefined;
    try {
      pi.sendUserMessage!(REVIEW_NOTE, { deliverAs: "followUp" });
    } catch (e: any) {
      warnOnce(
        ctx,
        "review-failed",
        `The strong model could not be asked to review the cheap model's work: ${String(e?.message ?? e).slice(0, 200)}`,
      );
      return undefined;
    }
    log({ kind: "applied", mechanism: "strong-review", reason });
    return undefined;
  }

  function cheapNote(event: any): any {
    const p = event?.payload;
    if (!s.main || !obj(p)) return undefined;
    let out: any;
    const note = measured() ? CHEAP_NOTE + MEASURED_CHEAP_NOTE : CHEAP_NOTE;
    if (Array.isArray(p.messages))
      out = {
        ...p,
        system: [
          ...(Array.isArray(p.system)
            ? p.system
            : p.system
              ? [{ type: "text", text: String(p.system) }]
              : []),
          { type: "text", text: note },
        ],
      };
    else if (Array.isArray(p.input)) {
      const lead = ["developer", "system"].includes(p.input[0]?.role) ? 1 : 0;
      out = {
        ...p,
        input: [
          ...p.input.slice(0, lead),
          { role: lead ? p.input[0].role : "developer", content: note },
          ...p.input.slice(lead),
        ],
      };
    } else return undefined;
    if (!s.noted) {
      s.noted = true;
      log({ kind: "applied", mechanism: "cheap-note" });
    }
    return out;
  }

  function stintsOf(messages: any[], strong: any, ctx: ControllerCtx): any[] {
    const entries = entriesOf(ctx);
    const { owned, active } = handoffsOf(entries);
    if (!owned.size) return [];
    const sourceOf = assistantEntryLookup(
      entries,
      ctx.sessionManager?.buildSessionProjection?.()?.entries,
    );
    const out: any[] = [];
    let cur: any = null;
    messages.forEach((m, i) => {
      const entryId = m?.role === "assistant" ? entryKey(sourceOf(m)) : null;
      const turn = owned.get(entryId);
      const span =
        turn && sameModel(turn.span.strong, strong) && sameModel(turn.span.cheap, m)
          ? turn.span
          : null;
      if (cur && !(span === cur.span || m?.role === "toolResult")) {
        out.push({ ...cur, end: i });
        cur = null;
      }
      if (span && !cur) cur = { start: i, key: turn!.key, entryId, span };
    });
    if (cur && !(s.main && cur.span === active)) out.push({ ...cur, end: messages.length });
    return out;
  }

  async function handBackView(event: any, ctx: ControllerCtx, outgoing = true): Promise<any> {
    restoreHandoff(ctx);
    configure(ctx);
    restoreCadence(ctx);
    const msgs = event?.messages;
    const strong = s.main ?? ctx?.model;
    if (!Array.isArray(msgs) || !strong) return undefined;
    const stints = stintsOf(msgs, strong, ctx);
    for (const st of stints) {
      const part = msgs.slice(st.start, st.end);
      const range = fingerprint(part);
      let attempt = 1;
      let compacted = false;
      const branch = entriesOf(ctx).slice(st.span.start + 1);
      for (const [index, e] of branch.entries()) {
        if (e.type === "compaction" || e.type === "compaction/summary") compacted = true;
        const isV2 =
          (e.type === "custom" && e.customType === LOG) || e.type === "sol-pi/v2";
        const d = isV2 && e.data;
        if (!d || !(d.stint === st.span.id || st.span.keys.has(d.stint))) continue;
        if (
          d.mechanism === "handback-note" &&
          d.note &&
          d.steps === part.length &&
          (d.stint === st.key ||
            (!compacted &&
              d.stint === st.span.id &&
              st.key === st.span.keys.values().next().value))
        ) {
          let saved = d.range;
          if (!saved) {
            const original = branch
              .slice(0, index)
              .filter((e: any) => e.type === "message" && e.message.role !== "system");
            const start = original.findIndex((e: any) => entryKey(e) === st.entryId);
            if (start >= 0)
              saved = fingerprint(original.slice(start, start + d.steps).map((e: any) => e.message));
          }
          if (saved === range) st.note = d.note;
        }
        if (d.mechanism === "handback-note-attempt" || d.mechanism === "handback-note")
          attempt = Math.max(attempt, (d.attempt ?? attempt) + 1);
      }
      const writer = findModel(ctx, st.span.cheap);
      if (st.note || !writer || attempt > 3) continue;
      if (
        !log({
          kind: "decision",
          mechanism: "handback-note-attempt",
          stint: st.span.id,
          attempt,
        })
      )
        continue;
      let r: any = null;
      try {
        r = await call(ctx, writer, {
          system: HANDBACK_NOTE_SYSTEM,
          purpose: "sol-pi-note",
          user: labeledTranscript(
            part,
            part.map((_, i) => i),
            4 * Math.floor((Number(writer.contextWindow) || 128000) / 2),
          ).text,
          maxTokens: 4000,
        });
      } catch (e: any) {
        r = { ok: false, error: String(e?.message ?? e).slice(0, 200) };
      }
      if (s.closed) return undefined;
      s.unbilled = addUsage(s.unbilled, r?.usage);
      const note = r?.ok && /\w/.test(r.text ?? "") ? String(r.text).trim() : null;
      if (note) {
        st.note = note;
        log({
          kind: "applied",
          mechanism: "handback-note",
          stint: st.key,
          steps: part.length,
          range,
          attempt,
          written: true,
          note,
          error: null,
          writer: `${writer.provider}/${writer.id}`,
          usage: r?.usage ?? null,
        });
      } else
        log({
          kind: "decision",
          mechanism: "handback-note-failure",
          stint: st.key,
          attempt,
          writer: `${writer.provider}/${writer.id}`,
          error: r?.error ?? "empty",
          usage: r?.usage ?? null,
        });
    }
    const out: any[] = [];
    const carried: any[] = [];
    const deliveries = bashDisabled() ? [] : jobs.deliveries(ctx);
    let at = 0;
    for (const st of stints) {
      const note = st.note || (isClaude(strong) ? NO_NOTE : null);
      if (!note) continue;
      const images = strong.input?.includes("image")
        ? recentImages(msgs.slice(st.start, st.end), NOTE_IMAGES)
        : [];
      out.push(
        ...msgs.slice(at, st.start),
        {
          role: "user",
          content: [{ type: "text", text: `${NOTE_HEAD}\n\n${note}` }, ...images],
          timestamp: msgs[st.start].timestamp,
        },
      );
      for (const result of deliveries.filter((j: any) => j.stint === st.span.id)) {
        const receipt = msgs.findIndex(
          (m: any) => m.role === "toolResult" && m.toolCallId === result.toolCallId,
        );
        if (
          carried.some((j) => j.launch === result.launch) ||
          (receipt >= 0 && !(st.start <= receipt && receipt < st.end))
        )
          continue;
        carried.push(result);
        out.push({
          role: "user",
          content: [{ type: "text", text: result.text }],
          timestamp: msgs[st.start].timestamp,
        });
      }
      at = st.end;
    }
    out.push(...msgs.slice(at));
    if (!s.main && sameModel(ctx.model, strong)) {
      for (const result of jobs.outstanding(strong, ctx, deliveries)) {
        if (carried.some((j) => j.launch === result.launch)) continue;
        carried.push(result);
        if (!out.some((m) => m.role === "toolResult" && m.toolCallId === result.toolCallId))
          out.push({
            role: "user",
            content: [{ type: "text", text: result.text }],
            timestamp: msgs.at(-1)?.timestamp,
          });
      }
      if (outgoing) jobs.handOver(carried, ctx);
    }
    return at || out.length !== msgs.length ? { messages: out } : undefined;
  }

  async function onAgentEnd(ctx: ControllerCtx): Promise<void> {
    if (s.main && !isClaude(s.main)) await moveTo(ctx, s.main, "cheap_model_ended_turn");
  }

  const yieldingBash =
    jobs.execute ??
    (async (def: any, id: any, params: any, signal: any, ctx: any) => {
      const r = await def.execute(id, params, signal, undefined, ctx);
      return r;
    });
  const backgroundNotices = jobs.notices ?? (() => undefined);

  return {
    state: s,
    gpu,
    noteImages,
    maybeJudge,
    switchAtTurnEnd,
    cheapNote,
    handBackView,
    onAgentEnd,
    yieldingBash,
    backgroundNotices,
    jobs,
    onTurnEnd,
    onBeforeCompact,
    configure,
    restoreHandoff,
    restoreCadence,
    modelSelected,
    status,
    warnOnce,
    close: () => {
      s.closed = true;
      s.epoch++;
    },
  };
}

export type Controller = ReturnType<typeof createController>;
