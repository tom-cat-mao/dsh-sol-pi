import { describe, expect, it } from "vitest";
import {
  CACHE_TTL_MS,
  carryUsd,
  cacheCold,
  classifyCall,
  cutGate,
  failureLedger,
  hasGpu,
  hasImage,
  labeledTranscript,
  pricesOf,
  recentImages,
  rereadsPerCut,
  scanEvents,
  SUMMARY_ONLY_SYSTEM,
  SUMMARY_SYSTEM,
  compactionText,
} from "../src/v2-handoff/policy.js";
import {
  CLAUDE_RETURN_INSTRUCTIONS,
  JUDGE_INSTRUCTIONS,
  MEASURED_CHEAP_NOTE,
  QUALITY_RULE,
  RETURN_INSTRUCTIONS,
  measuredInstructions,
  parseDecision,
  yieldMsFor,
} from "../src/v2-handoff/instructions.js";
import { parseReply, resolveCheapModel, resolveHandoffModel, resolveJudgeModel, callCheap } from "../src/v2-handoff/summarizer.js";
import { handoffsOf, modelRef } from "../src/v2-handoff/session.js";
import { piEntriesFromSession, piSurfaceView } from "../src/v2-handoff/dsh-adapter.js";
import { savingsOf } from "../src/v2-handoff/savings.js";

const SOL = { provider: "openai", id: "gpt-6.1-sol", api: "openai-responses", cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 }, contextWindow: 272000 };
const LUNA = { ...SOL, id: "gpt-6-luna", cost: { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.2 } };
const OPUS = { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages", cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, contextWindow: 1000000 };
const HAIKU = { ...OPUS, id: "claude-haiku-5-5", cost: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }, contextWindow: 200000 };
const OTHER = { provider: "elsewhere", id: "tiny", api: "anthropic-messages", cost: { input: 0.01, output: 0.01 }, contextWindow: 200000 };
const models = [SOL, LUNA, OPUS, HAIKU, OTHER];
const registry = (items: any[]) => ({
  getAvailable: () => items,
  find: (p: string, id: string) => items.find((m) => m.provider === p && m.id === id),
  hasConfiguredAuth: () => true,
});
const ctxOf = (model: any, items: any[] = models) => ({ model, modelRegistry: registry(items) });

function session({ turns = 30, users = { 0: "Optimize the data pipeline." } as Record<number, string>, t0 = 1_000_000, outChars = 40000, out = 120 } = {}) {
  const entries: any[] = [];
  let n = 0;
  let prefix = 8000;
  let prev = 0;
  let t = t0;
  const add = (m: any) => {
    entries.push({ type: "message", id: `e${n++}`, message: { ...m, timestamp: (t += 1000) } });
  };
  for (let i = 0; i < turns; i++) {
    if (users[i]) add({ role: "user", content: [{ type: "text", text: users[i] }] });
    const id = `call${i}`;
    add({
      role: "assistant",
      content: [
        { type: "thinking", thinking: i % 9 === 0 ? "plan ".repeat(400) : "ok" },
        { type: "toolCall", id, name: "bash", arguments: { command: `cat data/part${i}.txt` } },
      ],
      usage: { input: 10, cacheRead: prev, cacheWrite: prefix - prev - 10, output: out },
      stopReason: "toolUse",
    });
    prev = prefix;
    const chars = outChars;
    add({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: "x".repeat(chars) }], isError: false });
    prefix += out + chars / 4;
  }
  return entries.map((e) => ({ ...e, message: { ...e.message } }));
}

describe("SoL-Pi v2 policy parity", () => {
  it("classifies checks by command word and clears a failure only on an unambiguous pass", () => {
    const ev = (cmd: string, out: string, isError = false) =>
      classifyCall({ name: "bash", arguments: { command: cmd } }, { content: [{ type: "text", text: out }], isError });
    expect(ev("mkdir tests", "").kind).toBe(null);
    expect(ev("grep -rn submit src/", "").kind).toBe(null);
    expect(ev("timeout 600 pytest -x 2>&1 | tail -30", "1 passed").kind).toBe("check");
    expect(ev("bash -c 'exit 3'", "boom\n[exit code: 3]").failed).toBe(true);
    expect(ev("pytest -q", "FAILED test_a\n[exit code: 1]").failed).toBe(true);
    expect(ev("pytest -q", "1 passed\n[exit code: 0]").failed).toBe(false);
    expect(ev("pytest -q", "Error\nError handling covered; 2 passed\n[exit code: 0]").failed).toBe(false);
    expect(ev("cat err.log", "Error").failed).toBe(false);
    const stderrWordCalls = [
      { role: "assistant", content: [{ type: "toolCall", id: "w1", name: "bash", arguments: { command: "pytest -q" } }] },
      { role: "toolResult", toolCallId: "w1", content: [{ type: "text", text: "Error\n1 passed\n[exit code: 0]" }] },
    ];
    expect(failureLedger(scanEvents(stderrWordCalls)).size).toBe(0);
    const call = (id: string, out: string) => [
      { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: "pytest -x 2>&1 | tail -30" } }] },
      { role: "toolResult", toolCallId: id, content: [{ type: "text", text: out }] },
    ];
    expect(failureLedger(scanEvents([...call("a", "FAILED test_x - AssertionError"), ...call("b", "3 passed")])).size).toBe(0);
  });

  it("prices carry re-reads at read rate and expired-cache rewrites at write rate", () => {
    const P = pricesOf(OPUS.cost);
    const a = (p: number, read: number) => ({ role: "assistant", timestamp: 2, usage: { input: 0, cacheRead: read, cacheWrite: p - read, output: 0 } });
    const warm = carryUsd([a(100000, 0), a(150000, 100000)], P);
    const cold = carryUsd([a(100000, 0), a(150000, 0)], P);
    expect(Math.abs(warm - 50000 * 0.2e-6)).toBeLessThan(1e-9);
    expect(Math.abs(cold - 50000 * 5e-6)).toBeLessThan(1e-9);
  });

  it("cut gate prices cold caches without rewrite and uses the re-read prior", () => {
    const P = pricesOf(OPUS.cost);
    const SP = pricesOf(HAIKU.cost);
    const args = { X: 40000, S: 30000, remaining: 20, summaryInTokens: 40000, summaryOutTokens: 3000, stats: { resultTok: 2000, out: 500 }, P, SP };
    const warm = cutGate(args);
    const cold = cutGate({ ...args, cold: true });
    expect(warm.rewrite_usd).toBeGreaterThan(0);
    expect(cold.rewrite_usd).toBe(0);
    expect(Math.abs(cold.saving_usd - 40000 * (P.write + 19 * P.read))).toBeLessThan(1e-3);
    expect(cold.cold).toBe(true);
    const few = cutGate({ ...args, X: 30000, S: 8000, remaining: 20, summaryInTokens: 30000, summaryOutTokens: 1000, stats: { resultTok: 1500, out: 500, rereads: { calls: 3, steps: 3 } } });
    const many = cutGate({ ...args, X: 30000, S: 8000, remaining: 20, summaryInTokens: 30000, summaryOutTokens: 1000, stats: { resultTok: 1500, out: 500, rereads: { calls: 13, steps: 6 } } });
    expect(many.reread_usd).toBeGreaterThan(2 * few.reread_usd);
  });

  it("measures re-reads per cut from the session's own compactions", () => {
    const call = (name: string, args: any) => ({ type: "toolCall", id: `c${Math.random()}`, name, arguments: args });
    const step = (...calls: any[]) => ({ type: "message", message: { role: "assistant", content: calls } });
    const cut = { type: "compaction" };
    expect(rereadsPerCut([step(call("read", { path: "a.lean" }))], "/w")).toEqual({ calls: 3, steps: 3 });
    const entries = [
      step(call("read", { path: "a.lean" }), call("bash", { command: "sed -n '1,50p' b.lean | head -5" })),
      step(call("bash", { command: "cat > notes.md <<'EOF'\nb.lean\nEOF" })),
      cut,
      step(call("read", { path: "/w/a.lean", offset: 200 }), call("bash", { command: "timeout 60 cat b.lean && grep -n foo c.lean" })),
      step(call("bash", { command: "cat notes.md" })),
    ];
    expect(rereadsPerCut(entries, "/w")).toEqual({ calls: (2 + 3) / 2, steps: (1 + 3) / 2 });
  });

  it("detects a cold cache after a pause past the TTL unless the provider kept the prefix", () => {
    const msgs = (entries: any[]) => entries.map((e) => e.message);
    const paused = (entries: any[], pauseMs: number) =>
      entries.map((e, i) => (i === entries.length - 1 ? { ...e, message: { ...e.message, timestamp: e.message.timestamp + pauseMs } } : e));
    const base = session({ turns: 6 });
    expect(cacheCold(msgs(paused(base, 6 * 60_000)))).toBe(true);
    expect(cacheCold(msgs(paused(base, 3 * 60_000)))).toBe(false);
    expect(cacheCold(msgs(base))).toBe(false);
    const firstResult = base.findIndex((e) => e.message.role === "toolResult");
    const longer = base.map((e, i) => (i >= firstResult ? { ...e, message: { ...e.message, timestamp: e.message.timestamp + 6 * 60_000 } } : e));
    expect(cacheCold(msgs(paused(longer, 6 * 60_000)))).toBe(false);
  });

  it("labeled transcript omits reasoning and compaction text carries kept state", () => {
    const entries = session({ turns: 3 });
    const msgs = entries.map((e) => e.message);
    const transcript = labeledTranscript(msgs, msgs.map((_, i) => i), 100000);
    expect(transcript.text).not.toContain("plan plan");
    const text = compactionText({
      users: [{ text: "Keep API" }],
      summary: "did work",
      keptTurns: 1,
      results: [{ command: "pytest", tail: "3 passed" }],
      failures: [{ command: "pytest", tail: "FAILED" }],
      files: [{ path: "a.ts", text: "content" }, { path: "b.ts", text: null }],
    });
    expect(text).toContain("Keep API");
    expect(text).toContain("3 passed");
    expect(text).toContain("b.ts");
  });

  it("judge instructions, measured-work rule and decision parsing match v2", () => {
    for (const text of [JUDGE_INSTRUCTIONS, RETURN_INSTRUCTIONS, CLAUDE_RETURN_INSTRUCTIONS]) {
      const changed = measuredInstructions(text);
      expect(changed).not.toBe(text);
      expect(changed.split(QUALITY_RULE)).toHaveLength(2);
    }
    expect(parseDecision('x {"handoff": true, "phase": "a", "reason": "b"} y')).toEqual({ handoff: true, phase: "a", reason: "b" });
    expect(parseDecision('{"handoff": "yes"}')).toBeNull();
    expect(parseDecision("no json")).toBeNull();
    expect(parseDecision('{"handback": true, "phase": "p", "reason": "r"}', "handback")).toEqual({ handback: true, phase: "p", reason: "r" });
    expect(CLAUDE_RETURN_INSTRUCTIONS).toContain("a new algorithm or component");
    expect(RETURN_INSTRUCTIONS).not.toContain("designing or choosing an approach");
    expect(JUDGE_INSTRUCTIONS).toMatch(/writing or repairing a proof/);
    expect(MEASURED_CHEAP_NOTE).toMatch(/quality/);
  });

  it("parses summary replies and keeps a format slip with a usable summary", () => {
    expect(parseReply("<summary>did things</summary>").decision).toBe("cut");
    expect(parseReply("DECISION: CUT\nKEEP: T3, T7\n<summary>x</summary>").keep).toEqual([3, 7]);
    expect(parseReply("DECISION: DECLINE\n<summary>x</summary>").decision).toBe("decline");
    expect(SUMMARY_SYSTEM).toContain("KEEP");
    expect(SUMMARY_ONLY_SYSTEM).not.toMatch(/KEEP|CUT|DECLINE/);
  });

  it("resolves hand-off, judge and summary models following known pairs and overrides", () => {
    const all = registry([OPUS, HAIKU, SOL, LUNA, OTHER]);
    expect(resolveJudgeModel({ model: OPUS, modelRegistry: all }, {})?.id).toBe(HAIKU.id);
    expect(resolveJudgeModel({ model: SOL, modelRegistry: all }, {})?.id).toBe(LUNA.id);
    expect(resolveJudgeModel({ model: OPUS, modelRegistry: registry([OPUS, HAIKU, OTHER]) }, {})?.id).toBe(HAIKU.id);
    expect(resolveJudgeModel({ model: OPUS, modelRegistry: all }, { SOLPI_JUDGE_MODEL: `anthropic/${HAIKU.id}` })?.id).toBe(HAIKU.id);
    expect(resolveHandoffModel({ model: OPUS, modelRegistry: all }, {})?.id).toBe(HAIKU.id);
    expect(resolveHandoffModel({ model: SOL, modelRegistry: all }, {})?.id).toBe(LUNA.id);
    expect(resolveHandoffModel({ model: OPUS, modelRegistry: all }, { SOLPI_HANDOFF_MODEL: `openai/${LUNA.id}` })).toBeNull();
    expect(resolveJudgeModel({ model: OPUS, modelRegistry: all }, { SOLPI_JUDGE_MODEL: `openai/${LUNA.id}` })?.id).toBe(LUNA.id);
    expect(resolveHandoffModel({ model: HAIKU, modelRegistry: registry([HAIKU, OTHER]) }, {})).toBeNull();
    expect(resolveCheapModel({ model: OPUS, modelRegistry: registry([OPUS, HAIKU]) }, {})?.id).toBe(HAIKU.id);
    expect(resolveCheapModel({ model: HAIKU, modelRegistry: registry([OPUS, HAIKU]) }, {})).toBeNull();
    expect(resolveCheapModel({ model: OPUS, modelRegistry: all }, { SOLPI_SUMMARY_MODEL: "openai/gpt-6-luna" })?.id).toBe(LUNA.id);
  });

  it("known pairs beat unrelated cheaper models and unknown-model fallback still works", () => {
    for (const [main, cheap] of [[SOL, LUNA], [OPUS, HAIKU]] as const) {
      const strong = { ...main, id: `route/family/${main.id}` };
      const target = { ...cheap, id: `route/family/${cheap.id}` };
      const tiny = { ...cheap, id: "unrelated-tiny", cost: { input: 0.001, output: 0.001 } };
      const available = [strong, target, tiny, ...models];
      const ctx = { model: strong, modelRegistry: registry(available) };
      expect(resolveHandoffModel(ctx, {})?.id.split("/").at(-1)).toBe(cheap.id);
      expect(resolveJudgeModel(ctx, {})?.id.split("/").at(-1)).toBe(cheap.id);
      expect(resolveCheapModel(ctx, {})?.id.split("/").at(-1)).toBe(cheap.id);
      expect(resolveHandoffModel(ctx, { SOLPI_HANDOFF_MODEL: `${tiny.provider}/${tiny.id}` })).toEqual(expect.objectContaining({ id: tiny.id }));
      expect(resolveJudgeModel({ ...ctx, model: { ...strong, id: "unknown-large" } }, {})?.id).toBe(tiny.id);
    }
  });

  it("retries transient cheap summary calls with 5s doubling but not refusals", async () => {
    const replies = [
      { stopReason: "error", errorMessage: '429 {"type":"rate_limit_error","message":"Model capacity reached"}', content: [] },
      { stopReason: "stop", content: [{ type: "text", text: "<summary>ok</summary>" }], usage: { input: 9, output: 9 } },
    ];
    const waits: number[] = [];
    const ctx: any = { modelRegistry: { complete: async () => replies.shift() } };
    const r = await callCheap(ctx, HAIKU, { system: "s", user: "u" }, async (ms) => { waits.push(ms); });
    expect(r.ok).toBe(true);
    expect(waits).toEqual([5000]);
    let n = 0;
    const refused: any = { modelRegistry: { complete: async () => { n++; return { stopReason: "error", errorMessage: "400 content_filter", content: [] }; } } };
    expect((await callCheap(refused, HAIKU, { system: "s", user: "u" }, async () => {})).ok).toBe(false);
    expect(n).toBe(1);
  });

  it("derives tool result isError from event data exitCode, timedOut and aborted", () => {
    const makeSession = (data: any) => ({
      id: "s",
      snapshotEvents: () => [{ type: "tool/result", seq: 1, time: 1, data }],
      surface: { nodes: [1] },
    });
    const baseMsg = { id: "t1", role: "tool", toolCallId: "c1", content: [{ type: "text", text: "out" }], isError: false };
    const nonZero = { turn: 1, step: 1, message: baseMsg, value: { exitCode: 4, timedOut: false, aborted: false } };
    const zero = { turn: 1, step: 1, message: baseMsg, value: { exitCode: 0, timedOut: false, aborted: false } };
    const timedOut = { turn: 1, step: 1, message: baseMsg, value: { exitCode: null, timedOut: true, aborted: false } };
    const aborted = { turn: 1, step: 1, message: baseMsg, value: { exitCode: null, timedOut: false, aborted: true } };
    expect(piEntriesFromSession(makeSession(nonZero) as any)[0].message.isError).toBe(true);
    expect(piSurfaceView(makeSession(nonZero) as any).messages[0].isError).toBe(true);
    expect(piEntriesFromSession(makeSession(zero) as any)[0].message.isError).toBe(false);
    expect(piEntriesFromSession(makeSession(timedOut) as any)[0].message.isError).toBe(true);
    expect(piEntriesFromSession(makeSession(aborted) as any)[0].message.isError).toBe(true);
    expect(piEntriesFromSession(makeSession({ turn: 1, step: 1, exitCode: 2, message: baseMsg }) as any)[0].message.isError).toBe(true);
  });

  it("merges block-end full text over deltas by index so judge decisions parse", async () => {
    const json = '{"handoff": true, "phase": "routine", "reason": "ok"}';
    const ctx: any = {
      llm: {
        async *stream(options: any) {
          ctx.seenOptions = options;
          yield { type: "block-start", index: 0, block: { type: "reasoning" } };
          yield { type: "block-end", index: 0, block: { type: "reasoning", text: "thinking" } };
          yield { type: "text-delta", index: 1, text: '{"handoff": ' };
          yield { type: "text-delta", index: 1, text: '"true"' };
          yield { type: "block-end", index: 1, block: { type: "text", text: json } };
          yield { type: "text-delta", index: 2, text: "tail-delta-only" };
          yield { type: "usage", usage: { inputTokens: 20, outputTokens: 8 } };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
    };
    const r = await callCheap(ctx, HAIKU, { system: JUDGE_INSTRUCTIONS, user: "u", purpose: "sol-pi-judge" });
    expect(r.ok).toBe(true);
    expect(ctx.seenOptions.purpose).toBe("sol-pi-judge");
    const parsed = parseDecision(r.text!);
    expect(parsed).toEqual({ handoff: true, phase: "routine", reason: "ok" });

    const summaryText = "DECISION: CUT\nKEEP: none\n<summary>Condensed work log.</summary>";
    const summaryCtx: any = {
      llm: {
        async *stream(options: any) {
          summaryCtx.purpose = options.purpose;
          yield { type: "text-delta", index: 0, text: summaryText.slice(0, 12) };
          yield { type: "block-end", index: 0, block: { type: "text", text: summaryText } };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
    };
    const summaryReply = await callCheap(summaryCtx, HAIKU, { system: SUMMARY_SYSTEM, user: "u", purpose: "sol-pi-summary" });
    expect(parseReply(summaryReply.text!).summary).toBe("Condensed work log.");
    expect(summaryCtx.purpose).toBe("sol-pi-summary");

    const multi: any = {
      llm: {
        async *stream() {
          yield { type: "text-delta", index: 2, text: "C" };
          yield { type: "text-delta", index: 0, text: "A" };
          yield { type: "text-delta", index: 1, text: "wrong" };
          yield { type: "block-end", index: 1, block: { type: "text", text: "B" } };
          yield { type: "block-end", index: 3, block: { type: "tool-call", id: "t", name: "bash", arguments: "{}" } };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
    };
    expect((await callCheap(multi, HAIKU, { system: "s", user: "u" })).text).toBe("ABC");

    const failed: any = {
      llm: {
        async *stream() {
          yield { type: "text-delta", index: 0, text: json };
          yield { type: "block-end", index: 0, block: { type: "text", text: json } };
          yield { type: "finish", reason: { kind: "error", failure: { message: "provider boom" } } };
        },
      },
    };
    expect(await callCheap(failed, HAIKU, { system: "s", user: "u" })).toMatchObject({ ok: false, error: "error", detail: "provider boom" });
    const throwing: any = {
      llm: {
        async *stream() {
          yield { type: "text-delta", index: 0, text: json };
          throw new Error("network down");
        },
      },
    };
    expect(await callCheap(throwing, HAIKU, { system: "s", user: "u" })).toMatchObject({ ok: false, error: "exception", detail: "network down" });
  });

  it("uses dsh llm.stream for cheap calls and normalizes usage", async () => {
    const calls: any[] = [];
    const ctx: any = {
      llm: {
        async *stream(options: any) {
          calls.push(options);
          yield { type: "text-delta", index: 0, text: "hello" };
          yield { type: "usage", usage: { inputTokens: 11, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 } };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
    };
    const r = await callCheap(ctx, HAIKU, { system: "sys", user: "usr", maxTokens: 128 });
    expect(r).toMatchObject({ ok: true, text: "hello", usage: { input: 11, output: 4, cacheRead: 2, cacheWrite: 1 } });
    expect(calls[0]).toMatchObject({ provider: "anthropic", model: "claude-haiku-5-5", system: "sys", maxTokens: 128 });
  });

  it("reports measured work from images or a GPU device probe", () => {
    expect(hasImage([{ role: "toolResult", content: [{ type: "image", attachment: {} }] }])).toBe(true);
    expect(hasImage([{ role: "toolResult", content: [{ type: "text", text: "x" }] }])).toBe(false);
    expect(hasGpu((p) => p === "/dev/nvidia0")).toBe(true);
    expect(hasGpu(() => false)).toBe(false);
    const msgs = [
      { role: "toolResult", toolCallId: "a", content: [{ type: "text", text: "x" }, { type: "image", data: "1" }] },
      { role: "toolResult", toolCallId: "b", content: [{ type: "image", data: "2" }, { type: "image", data: "3" }] },
    ];
    expect(recentImages(msgs, 2).map((b) => b.data)).toEqual(["2", "3"]);
  });

  it("uses Claude's 2-minute bash yield timeout and the 10-minute GPU timeout", () => {
    expect(CACHE_TTL_MS).toBe(300000);
    expect(yieldMsFor(OPUS)).toBe(120000);
    expect(yieldMsFor(OPUS, true)).toBe(600000);
    expect(yieldMsFor(SOL, true)).toBe(300000);
  });

  it("reconstructs hand-off spans and reports savings including judge and note fees", () => {
    const entries: any[] = [];
    const add = (message: any, id?: string) => entries.push({ type: "message", id: id ?? `m${entries.length}`, message });
    const switchTo = (reason: string, strong: any, cheap: any) =>
      entries.push({
        type: "custom",
        id: `s${entries.length}`,
        customType: "sol-pi-v2",
        data: { mechanism: "momentum-switch", reason, to: `${cheap.provider}/${cheap.id}`, strong, cheap },
      });
    add({ role: "assistant", provider: SOL.provider, model: SOL.id, timestamp: 1, content: [], usage: { input: 10, output: 1 } });
    switchTo("handoff", SOL, LUNA);
    add({ role: "assistant", provider: LUNA.provider, model: LUNA.id, timestamp: 2, content: [], usage: { input: 100000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } } }, "cheap0");
    add({ role: "assistant", provider: LUNA.provider, model: LUNA.id, timestamp: 3, content: [], usage: { input: 100000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } } }, "cheap1");
    switchTo("handback", SOL, LUNA);
    entries.push({ type: "custom", id: "judge1", customType: "sol-pi-v2", data: { mechanism: "handoff-judge", handoff: true, usage: { cost: { total: 0.01 } } } });
    entries.push({ type: "custom", id: "note1", customType: "sol-pi-v2", data: { mechanism: "handback-note", stint: "cheap0", steps: 1, note: "n", usage: { cost: { total: 0.03 } } } });
    const scan = handoffsOf(entries);
    expect(scan.spans).toHaveLength(1);
    expect(scan.spans[0]?.keys.size).toBe(2);
    expect(modelRef(entries[1])).toEqual(null);
    expect(modelRef({ type: "model/selection", data: { provider: "openai", model: "gpt-6-luna" } })).toEqual({ provider: "openai", id: "gpt-6-luna" });
    const save = savingsOf(entries, registry(models));
    expect(save.total).toBeCloseTo((2 * (100000 * 2 + 1000 * 10) / 1e6 - 2 * 0.05) - 0.01 - 0.03, 9);
  });

  it("counts one-hour cache writes at twice the input rate and aborted turns earn no savings", () => {
    const entries: any[] = [];
    entries.push({ type: "custom", id: "sw1", customType: "sol-pi-v2", data: { mechanism: "momentum-switch", reason: "handoff", strong: OPUS, cheap: HAIKU } });
    entries.push({ type: "message", id: "m1", message: { role: "assistant", provider: HAIKU.provider, model: HAIKU.id, timestamp: 1, content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 100000, cacheWrite1h: 100000, cost: { total: 0.1 } } } });
    expect(savingsOf(entries, registry(models)).total).toBeCloseTo(100000 * 4 * 2 / 1e6 - 0.1, 9);
    entries[1].message.usage = { input: 100000, output: 0, cost: { total: 0.05 } };
    entries[1].message.stopReason = "aborted";
    expect(savingsOf(entries, registry(models)).total).toBeCloseTo(-0.05, 9);
  });

  it("handles duplicate model/timestamp turns by keeping the entry key in handoff keys", () => {
    const cheap = { provider: "cheap", id: SOL.id };
    const entries: any[] = [
      { type: "model_change", id: "mc1", provider: cheap.provider, modelId: cheap.id },
      { type: "custom", id: "h1", customType: "sol-pi-v2", data: { mechanism: "momentum-switch", reason: "handoff", strong: SOL, cheap } },
      { type: "message", id: "c1", message: { role: "assistant", provider: cheap.provider, model: cheap.id, timestamp: 2, content: [] } },
      { type: "message", id: "c2", message: { role: "assistant", provider: cheap.provider, model: cheap.id, timestamp: 2, content: [] } },
    ];
    const scan = handoffsOf(entries);
    expect(scan.active?.keys.has("c1")).toBe(true);
    expect(scan.owned.get("c1")?.span.id).toBe("h1");
  });
});
