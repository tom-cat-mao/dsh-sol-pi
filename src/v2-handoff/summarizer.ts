/*
 * Ported from SoL-Pi v2 (v2/pi/lib/summarizer.js, commit 79550de), MIT.
 * Resolve hand-off, judge and summary models and make provider-neutral nested calls.
 * The dsh adapter uses ctx.llm.stream(); the Pi-shaped modelRegistry.complete path is
 * retained for parity tests and non-dsh hosts.
 */
import type { GenerateOptions, LlmRequestPurpose } from "@deepseek-ai/dsh-llm/types";
import { CACHE_TTL_MS } from "./policy.js";

declare module "@deepseek-ai/dsh-llm/types" {
  interface LlmRequestPurposeMap {
    "sol-pi-judge": true;
    "sol-pi-summary": true;
    "sol-pi-note": true;
  }
}

export interface CostLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
  tiers?: { inputTokensAbove: number }[];
}

export interface ModelRecord {
  provider: string;
  id: string;
  name?: string;
  type?: string;
  api?: string;
  cost?: CostLike;
  contextWindow?: number;
  input?: readonly string[];
  [key: string]: unknown;
}

export interface ModelRegistryLike {
  find?(provider: string, id: string): ModelRecord | undefined | null;
  getAvailable?(): readonly ModelRecord[];
  hasConfiguredAuth?(model: ModelRecord): boolean | undefined;
  complete?(
    model: ModelRecord,
    options: {
      systemPrompt: string;
      messages: { role: string; content: any[]; timestamp: number }[];
    },
    opts: { maxTokens: number; signal?: AbortSignal; cacheRetention?: string },
  ): Promise<any>;
}

export interface ModelOverrides {
  handoff?: string;
  judge?: string;
  summary?: string;
}

export interface ResolutionContext {
  model?: ModelRecord | null;
  modelRegistry?: ModelRegistryLike | null;
  llm?: any;
  get?: (name: string) => unknown;
  modelOverrides?: ModelOverrides;
}

const price = (m: any): number => (Number(m?.cost?.input) || 0) + (Number(m?.cost?.output) || 0);
export const PAIRS: Record<string, string> = {
  "gpt-6.1-sol": "gpt-6-luna",
  "gpt-6.2-sol": "gpt-6-luna",
  "claude-opus-5-5": "claude-haiku-5-5",
};
const modelName = (m: any): string => String(m.id).split("/").at(-1)!;

function cheapest(
  ctx: ResolutionContext | null | undefined,
  want: string | undefined,
  sameApi: boolean,
): ModelRecord | null {
  const main = ctx?.model;
  const reg = ctx?.modelRegistry;
  if (!main || !reg) return null;
  if (want) {
    const i = want.indexOf("/");
    return i > 0 ? (reg.find?.(want.slice(0, i), want.slice(i + 1)) ?? null) : null;
  }
  const candidates = (reg.getAvailable?.() ?? [])
    .filter(
      (m) =>
        m.provider === main.provider &&
        (!m.type || m.type === "chat") &&
        (!sameApi || m.api === main.api) &&
        price(m) > 0 &&
        price(m) < price(main),
    )
    .sort((a, b) => price(a) - price(b));
  const pair = PAIRS[modelName(main)];
  const known =
    pair &&
    candidates.find((m) =>
      sameApi ? modelName(m) === pair : Object.values(PAIRS).includes(modelName(m)),
    );
  return known || candidates[0] || null;
}

export const resolveCheapModel = (
  ctx: ResolutionContext,
  env: Record<string, string | undefined> = process.env,
): ModelRecord | null => cheapest(ctx, ctx?.modelOverrides?.summary || env.SOLPI_SUMMARY_MODEL, true);

export function resolveHandoffModel(
  ctx: ResolutionContext,
  env: Record<string, string | undefined> = process.env,
): ModelRecord | null {
  const want = ctx?.modelOverrides?.handoff || env.SOLPI_HANDOFF_MODEL;
  const target = cheapest(ctx, want, true);
  const main = ctx?.model;
  if (
    target &&
    want &&
    (!ctx.modelRegistry?.getAvailable?.().some((m) => m.provider === target.provider && m.id === target.id) ||
      ctx.modelRegistry?.hasConfiguredAuth?.(target) !== true)
  )
    return null;
  return target &&
    target.api === main?.api &&
    (target.id !== main?.id || target.provider !== main?.provider)
    ? target
    : null;
}

export const resolveJudgeModel = (
  ctx: ResolutionContext,
  env: Record<string, string | undefined> = process.env,
): ModelRecord | null => cheapest(ctx, ctx?.modelOverrides?.judge || env.SOLPI_JUDGE_MODEL, false);

const TRANSIENT_RE = /\b(429|500|502|503|504|529)\b|rate.?limit|overloaded|capacity/i;

export interface CheapCallArgs {
  system: string;
  user: string;
  images?: any[];
  signal?: AbortSignal;
  maxTokens?: number;
  purpose?: LlmRequestPurpose;
}

export interface CheapCallResult {
  ok: boolean;
  text?: string;
  error?: string;
  detail?: string;
  usage?: any;
  latencyMs: number;
}

export async function callCheap(
  ctx: ResolutionContext,
  model: ModelRecord,
  args: CheapCallArgs,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<CheapCallResult> {
  const t0 = Date.now();
  const signal = args.signal ?? AbortSignal.timeout(CACHE_TTL_MS);
  for (let wait = 5000; ; wait *= 2) {
    const r = await callOnce(ctx, model, { ...args, signal });
    if (
      r.ok ||
      !TRANSIENT_RE.test(`${r.error} ${r.detail}`) ||
      signal.aborted ||
      Date.now() - t0 + wait > CACHE_TTL_MS
    )
      return { ...r, latencyMs: Date.now() - t0 };
    await sleep(wait);
  }
}

function normalizeUsage(raw: any): any {
  if (!raw || typeof raw !== "object") return raw ?? null;
  if (
    "input" in raw ||
    "cacheRead" in raw ||
    "cacheWrite" in raw ||
    "inputTokens" in raw
  ) {
    const out: any = { ...raw };
    if (out.input === undefined) out.input = raw.inputTokens ?? 0;
    if (out.output === undefined) out.output = raw.outputTokens ?? 0;
    if (out.cacheRead === undefined) out.cacheRead = raw.cacheReadTokens ?? 0;
    if (out.cacheWrite === undefined) out.cacheWrite = raw.cacheWriteTokens ?? 0;
    if (out.totalTokens === undefined && raw.totalTokens !== undefined) out.totalTokens = raw.totalTokens;
    return out;
  }
  return raw;
}

async function callOnce(
  ctx: ResolutionContext,
  model: ModelRecord,
  {
    system,
    user,
    images = [],
    signal,
    maxTokens = 16000,
    purpose,
  }: CheapCallArgs & { signal: AbortSignal },
): Promise<Omit<CheapCallResult, "latencyMs">> {
  try {
    const registry = ctx.modelRegistry;
    if (typeof registry?.complete === "function") {
      const res = await registry.complete(
        model,
        {
          systemPrompt: system,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: user }, ...images],
              timestamp: Date.now(),
            },
          ],
        },
        { maxTokens, signal, cacheRetention: "none" },
      );
      const text = (res?.content ?? [])
        .filter((b: any) => b?.type === "text")
        .map((b: any) => b.text)
        .join("");
      if (res?.stopReason !== "stop" || !text.trim()) {
        return {
          ok: false,
          error: res?.stopReason ?? "no_reply",
          detail: String(res?.errorMessage ?? "").slice(0, 200),
          usage: normalizeUsage(res?.usage ?? null),
        };
      }
      return { ok: true, text, usage: normalizeUsage(res?.usage ?? null) };
    }
    const llm =
      ctx.llm ??
      (typeof ctx.get === "function" ? (ctx.get("llm") as any) : undefined);
    if (!llm || typeof llm.stream !== "function") {
      return { ok: false, error: "no_llm", detail: "llm service unavailable", usage: null };
    }
    const content: any[] = [{ type: "text", text: user }];
    for (const img of images) {
      if (img && typeof img === "object" && (img.attachment || img.data)) content.push(img);
    }
    const options: GenerateOptions = {
      provider: model.provider,
      model: model.id,
      system,
      messages: [{ role: "user", content }],
      maxTokens,
      signal,
      ...(purpose === undefined ? {} : { purpose }),
    };
    let stop: "stop" | "error" | "aborted" | "length" = "stop";
    let errorMessage = "";
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    const blocks = new Map<number, string>();
    const deltas = new Map<number, string>();
    for await (const chunk of llm.stream(options)) {
      if (chunk.type === "text-delta") {
        const index = chunk.index ?? 0;
        deltas.set(index, (deltas.get(index) ?? "") + chunk.text);
      } else if (chunk.type === "block-end") {
        if (chunk.block?.type === "text") blocks.set(chunk.index ?? 0, chunk.block.text);
      } else if (chunk.type === "usage") {
        input = chunk.usage.inputTokens ?? chunk.usage.input ?? 0;
        output = chunk.usage.outputTokens ?? chunk.usage.output ?? 0;
        cacheRead = chunk.usage.cacheReadTokens ?? chunk.usage.cacheRead ?? 0;
        cacheWrite = chunk.usage.cacheWriteTokens ?? chunk.usage.cacheWrite ?? 0;
      } else if (chunk.type === "finish") {
        if (chunk.reason.kind === "stop" || chunk.reason.kind === "tool-calls") stop = "stop";
        else if (chunk.reason.kind === "max-tokens") stop = "length";
        else if (chunk.reason.kind === "aborted") {
          stop = "aborted";
          errorMessage = chunk.reason.failure?.message ?? "aborted";
        } else if (chunk.reason.kind === "error") {
          stop = "error";
          errorMessage = chunk.reason.failure?.message ?? "error";
        }
      }
    }
    const indices = new Set([...blocks.keys(), ...deltas.keys()]);
    const joined = [...indices]
      .sort((a, b) => a - b)
      .map((index) => blocks.get(index) ?? deltas.get(index) ?? "")
      .join("")
      .trim();
    const usage = { input, output, cacheRead, cacheWrite };
    if (stop !== "stop" || !joined) {
      return {
        ok: false,
        error: stop === "stop" ? "no_reply" : stop,
        detail: errorMessage.slice(0, 200),
        usage,
      };
    }
    return { ok: true, text: joined, usage };
  } catch (e: any) {
    return {
      ok: false,
      error: "exception",
      detail: String(e?.message ?? e).slice(0, 200),
      usage: null,
    };
  }
}

export function parseReply(text: string): {
  decision: string | null;
  reason: string;
  keep: number[];
  summary: string;
} {
  const t = String(text || "");
  const dm = t.match(/DECISION\s*:\s*[*`"]*\s*(CUT|DECLINE)\b/i);
  const reason = (t.match(/REASON\s*:\s*(.*)/i)?.[1] ?? "").trim().slice(0, 300);
  const km = t.match(/KEEP\s*:\s*([^\n]*)/i);
  const keep: number[] = [];
  if (km)
    for (const mm of km[1]!.matchAll(/\bT\s?(\d{1,4})\b/gi)) {
      const n = Number(mm[1]);
      if (!keep.includes(n)) keep.push(n);
    }
  const sm = t.match(/<summary>([\s\S]*?)<\/summary>/i) ?? t.match(/<summary>([\s\S]*)$/i);
  const summary = sm ? sm[1]!.trim() : "";
  let decision: string | null = dm ? dm[1]!.toLowerCase() : null;
  if (decision === null && /\w/.test(summary)) decision = "cut";
  return { decision, reason, keep, summary };
}
