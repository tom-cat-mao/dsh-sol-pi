import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FakeContext,
  FakeSession,
  cleanupDirs,
  tempDir,
  withDshHome,
} from "./helpers.js";
import {
  apply,
  Config,
  inject,
  name,
  resolveCompactionService,
  v2HandoffEnabled,
} from "../src/v2-handoff/index.js";
import {
  HANDBACK_NOTE_SYSTEM,
  JUDGE_INSTRUCTIONS,
  NOTE_HEAD,
  RETURN_INSTRUCTIONS,
} from "../src/v2-handoff/instructions.js";
import { SUMMARY_ONLY_SYSTEM, SUMMARY_SYSTEM } from "../src/v2-handoff/policy.js";
import { V2_EVENT } from "../src/v2-handoff/dsh-adapter.js";

const SOL = { provider: "openai", id: "gpt-6.1-sol", api: "openai-responses", cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 }, contextWindow: 272000, input: ["text", "image"] };
const LUNA = { ...SOL, id: "gpt-6-luna", cost: { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.2 } };
const OPUS = { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages", cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, contextWindow: 1000000, input: ["text", "image"] };
const HAIKU = { ...OPUS, id: "claude-haiku-5-5", cost: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }, contextWindow: 200000 };
const ALL_MODELS = [SOL, LUNA, OPUS, HAIKU];

const dirs: string[] = [];
let restoreHome: () => void;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "sol-pi-v2-home-"));
  dirs.push(root);
  restoreHome = withDshHome(root);
});

afterEach(async () => {
  restoreHome?.();
  await cleanupDirs(dirs);
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await tick();
};

class TestSession extends FakeSession {
  clock = 1_000_000;
  onEvent: ((session: TestSession, event: any) => void) | undefined;
  append(type: string, data: unknown, opts?: any): any {
    const event = super.append(type, data, opts);
    this.clock += 1000;
    event.time = this.clock;
    const nodes = (this as any).nodes as number[];
    if (opts?.surfaceOp && typeof opts.surfaceOp === "object" && opts.surfaceOp.op === "replace") {
      const { startSeq, endSeq } = opts.surfaceOp;
      const tail = nodes.lastIndexOf(event.seq);
      if (tail >= 0) nodes.splice(tail, 1);
      const start = nodes.indexOf(startSeq);
      const end = nodes.indexOf(endSeq);
      if (start >= 0 && end >= start) nodes.splice(start, end - start + 1, event.seq);
      else nodes.push(event.seq);
    }
    this.onEvent?.(this, event);
    return event;
  }
}

interface FakeLlm {
  calls: { provider: string; model: string; system?: string; messages: any[]; maxTokens?: number; purpose?: string }[];
  listProviders(): { id: string }[];
  listModels(provider: string): Promise<any[]>;
  resolveModelInfo(provider: string, model: string): Promise<any>;
  stream(options: any): AsyncIterable<any>;
}

function fakeLlm(handler?: (options: any) => string): FakeLlm {
  const calls: FakeLlm["calls"] = [];
  return {
    calls,
    listProviders: () => [
      { id: "openai" },
      { id: "anthropic" },
    ],
    async listModels(provider: string) {
      return ALL_MODELS.filter((m) => m.provider === provider).map((m) => ({
        provider: m.provider,
        id: m.id,
        name: m.id,
        inputModalities: m.input,
      }));
    },
    async resolveModelInfo(provider: string, model: string) {
      const m = ALL_MODELS.find((x) => x.provider === provider && x.id === model);
      return { provider, id: model, name: model, context: { contextWindow: m?.contextWindow ?? 128000 }, inputModalities: m?.input };
    },
    async *stream(options: any) {
      calls.push({ provider: options.provider, model: options.model, system: options.system, messages: options.messages, maxTokens: options.maxTokens, purpose: options.purpose });
      const text =
        handler?.(options) ??
        (options.system === JUDGE_INSTRUCTIONS
          ? '{"handoff": true, "phase": "routine", "reason": "ok"}'
          : options.system === RETURN_INSTRUCTIONS
            ? '{"handback": false, "phase": "p", "reason": "r"}'
            : options.system === HANDBACK_NOTE_SYSTEM
              ? "Done: checked files."
              : options.system === SUMMARY_SYSTEM || options.system === SUMMARY_ONLY_SYSTEM
                ? "DECISION: CUT\n<summary>Compacted.</summary>"
                : "OK");
      yield { type: "text-delta", index: 0, text: text.slice(0, Math.ceil(text.length / 2)) };
      yield { type: "text-delta", index: 0, text: text.slice(Math.ceil(text.length / 2)) };
      yield { type: "block-end", index: 0, block: { type: "text", text } };
      yield { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
}

function makeAgent(session: TestSession, initial: any) {
  let current: any = { provider: initial.provider, model: initial.id };
  const selections: any[] = [];
  const followups: any[] = [];
  const agent: any = {
    id: session.id,
    session,
    options: {},
    selections,
    followups,
    model: {
      current: () => current,
      select(selection: any) {
        selections.push(selection);
        current = selection;
        session.append("model/selection", { ...selection });
        return undefined;
      },
    },
    followup(message: any) {
      followups.push(message);
    },
  };
  return agent;
}

function setup(opts: { model?: any; handler?: (options: any) => string; config?: Record<string, unknown>; bashYieldService?: any; compaction?: any } = {}) {
  const model = opts.model ?? SOL;
  const ctx = new FakeContext();
  const llm = fakeLlm(opts.handler);
  ctx.provide("llm", llm);
  const sections: any[] = [];
  const systemPrompt = {
    section(def: any) {
      sections.push(def);
      return () => {};
    },
    getSectionOrder: () => 450,
  };
  ctx.provide("systemPrompt", systemPrompt);
  if (opts.bashYieldService) ctx.provide("solPiV2BashYield", opts.bashYieldService);
  if (opts.compaction) ctx.provide("compaction", opts.compaction);
  const session = new TestSession("v2-session", "/work");
  const agent = makeAgent(session, model);
  ctx.provide("agents", { list: () => [agent] });
  session.onEvent = (s, event) => {
    for (const listener of ctx.listeners.get("session/event") ?? []) listener(s, event);
  };
  apply(ctx as any, opts.config ?? {});
  const selectListener = ctx.listeners.get("model/selection") ?? [];
  void selectListener;
  return { ctx, llm, session, agent, sections, model };
}

function appendAssistant(
  session: TestSession,
  model: any,
  text: string,
  opts: { tool?: { id: string; name: string; arguments: string } } = {},
) {
  const content: any[] = [{ type: "text", text }];
  if (opts.tool)
    content.push({
      type: "tool-call",
      id: opts.tool.id,
      name: opts.tool.name,
      arguments: opts.tool.arguments,
    });
  return session.append("assistant/message", {
    turn: 1,
    step: 1,
    message: {
      id: `a${session.clock}`,
      role: "assistant",
      content,
      source: { kind: "model", provider: model.provider, model: model.id },
    },
    stream: [],
    usage: { inputTokens: 1000, outputTokens: 50 },
  });
}

function appendUser(session: TestSession, text: string) {
  return session.append("user/message", {
    id: `u${session.clock}`,
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "user" },
  });
}

function appendToolResult(session: TestSession, callId: string, text: string, extra: any = {}) {
  return session.append("tool/result", {
    turn: 1,
    step: 1,
    message: {
      id: `t${session.clock}`,
      role: "tool",
      content: arrayContent(text, extra.image),
      source: { kind: "tool", callId },
      toolCallId: callId,
    },
  });
}

function arrayContent(text: string, image?: any): any[] {
  const c: any[] = [{ type: "text", text }];
  if (image) c.push({ type: "image", attachment: image });
  return c;
}

function sessionEvents(session: TestSession, type: string) {
  return session.events.filter((event: any) => event.type === type);
}

async function preStep(ctx: FakeContext, agent: any, selection: any = agent.model.current()) {
  const signal = new AbortController().signal;
  return ctx.waterfall(
    "agent/pre-step",
    { agent, messages: [], turn: 1, step: 1, signal, modelSelection: selection },
    async () => ({ kind: "enter", messages: [] }),
  );
}

describe("SoL-Pi v2 dsh plugin wiring", () => {
  it("exposes Cordis metadata and config schema", () => {
    expect(name).toBe("sol-pi-v2-handoff");
    expect(inject).toContain("llm");
    expect(Config).toBeDefined();
  });

  it("mounts unconditionally regardless of legacy SoL-Pi JSON or env flags", () => {
    const root = mkdtempSync(join(tmpdir(), "sol-pi-v2-cfg-"));
    dirs.push(root);
    const restore = withDshHome(root);
    try {
      const agentDir = join(root, "agent");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        join(agentDir, "sol-pi.json"),
        JSON.stringify({ version: 1, actionFusion: true, observationPack: true, v2Handoff: false }),
      );
      const mounted = new FakeContext();
      apply(mounted as any, {});
      expect(mounted.listeners.get("agent/pre-step")).toHaveLength(1);
      expect(mounted.listeners.get("session/event")).toHaveLength(1);
      expect(v2HandoffEnabled(false, false)).toBe(false);
      expect(v2HandoffEnabled(true, false)).toBe(true);
      const prev = process.env.SOLPI_V2_HANDOFF;
      process.env.SOLPI_V2_HANDOFF = "0";
      try {
        expect(v2HandoffEnabled(undefined, false)).toBe(false);
      } finally {
        if (prev === undefined) delete process.env.SOLPI_V2_HANDOFF;
        else process.env.SOLPI_V2_HANDOFF = prev;
      }
    } finally {
      restore();
    }
  });

  it("hands off after ten judged calls, injects the cheap prompt, and returns with a durable note", async () => {
    const { ctx, llm, session, agent, sections } = setup({
      handler: (options) => {
        if (options.system === JUDGE_INSTRUCTIONS) return '{"handoff": true, "phase": "tests", "reason": "routine"}';
        if (options.system === RETURN_INSTRUCTIONS) return '{"handback": true, "phase": "stuck", "reason": "done"}';
        if (options.system === HANDBACK_NOTE_SYSTEM) return "Done: ran tests.\nState: all good.";
        return "OK";
      },
    });
    // No note/cheap prompt before hand-off.
    expect(sections).toHaveLength(1);
    expect(sections[0].text({ session, modelSelection: { provider: SOL.provider, model: SOL.id } })).toBe("");
    appendUser(session, "Optimize the pipeline and keep the API.");
    for (let i = 1; i <= 10; i++) {
      appendAssistant(session, SOL, `strong step ${i}`, { tool: { id: `c${i}`, name: "bash", arguments: "{}" } });
      appendToolResult(session, `c${i}`, `out ${i}`);
    }
    await flush(8);
    expect(agent.selections.some((s: any) => s.provider === LUNA.provider && s.model === LUNA.id)).toBe(true);
    expect(llm.calls.find((c) => c.system === JUDGE_INSTRUCTIONS)?.purpose).toBe("sol-pi-judge");
    expect(
      sections[0].text({ session, modelSelection: { provider: LUNA.provider, model: LUNA.id } }),
    ).toContain("You have taken over this session");
    expect(sections[0].text({ session, modelSelection: { provider: SOL.provider, model: SOL.id } })).toBe("");

    for (let i = 11; i <= 20; i++) {
      appendAssistant(session, LUNA, `cheap step ${i}`, { tool: { id: `c${i}`, name: "bash", arguments: "{}" } });
      appendToolResult(session, `c${i}`, `cheap out ${i}`);
    }
    await flush(10);
    expect(agent.selections.some((s: any) => s.provider === SOL.provider && s.model === SOL.id)).toBe(true);
    const signal = new AbortController().signal;
    await ctx.waterfall(
      "agent/turn-stopping",
      { agent, turn: 1, signal },
      async () => undefined,
    );
    await flush(8);
    const noteEvents = session.events.filter(
      (event: any) => event.type === "user/message" && event.data?.source?.kind === "sol-pi-v2-handoff",
    );
    expect(noteEvents.length).toBeGreaterThan(0);
    expect(noteEvents.some((e: any) => JSON.stringify(e.data.content).includes("Done: ran tests."))).toBe(true);
    expect(noteEvents.some((e: any) => JSON.stringify(e.data.content).includes(NOTE_HEAD))).toBe(true);
    const applied = sessionEvents(session, V2_EVENT).filter(
      (e: any) => e.data?.mechanism === "handback-note",
    );
    expect(applied.length).toBeGreaterThan(0);
    expect(llm.calls.find((c) => c.system === HANDBACK_NOTE_SYSTEM)?.purpose).toBe("sol-pi-note");
  });

  it("leaves priced compaction off by default and runs it only when pricedCompaction is enabled", async () => {
    const seedHeavy = (session: TestSession) => {
      appendUser(session, "Optimize this pipeline.");
      for (let i = 0; i < 30; i++) {
        const id = `heavy-${i}`;
        session.append("assistant/message", {
          turn: 1,
          step: i + 1,
          message: {
            id: `ha-${i}`,
            role: "assistant",
            content: [{ type: "text", text: "analysis ".repeat(450) }, { type: "tool-call", id, name: "bash", arguments: `{"command":"pnpm test ${i}"}` }],
            source: { kind: "model", provider: OPUS.provider, model: OPUS.id },
          },
          stream: [],
          usage: { inputTokens: 0, cacheReadTokens: 50_000 + i * 4_000, cacheWriteTokens: 0, outputTokens: 500 },
        });
        session.append("tool/result", {
          turn: 1,
          step: i + 1,
          message: { id: `tr-${i}`, role: "tool", content: [{ type: "text", text: "result ".repeat(1200) }], source: { kind: "tool", callId: id }, toolCallId: id, isError: false },
        });
      }
    };
    const off = setup({ model: OPUS });
    seedHeavy(off.session);
    await preStep(off.ctx, off.agent, { provider: OPUS.provider, model: OPUS.id });
    expect(sessionEvents(off.session, "compaction/start")).toHaveLength(0);
    expect(off.llm.calls.some((c) => c.system === SUMMARY_SYSTEM)).toBe(false);

    const on = setup({ model: OPUS, config: { pricedCompaction: true } });
    seedHeavy(on.session);
    await preStep(on.ctx, on.agent, { provider: OPUS.provider, model: OPUS.id });
    expect(on.llm.calls.some((c) => c.system === SUMMARY_SYSTEM && c.purpose === "sol-pi-summary")).toBe(true);
    expect(sessionEvents(on.session, "compaction/start")).toHaveLength(1);
    expect(sessionEvents(on.session, "compaction/end")).toHaveLength(1);
  });

  it("generates and applies hand-back notes without marking job deliveries handed over", async () => {
    let handOverCalls = 0;
    const countingHandOver = () => { handOverCalls++; };
    const jobs = {
      deliveries: () => [{ job: 1, launch: "l1", toolCallId: "bg-carrier", stint: "", text: "job output" }],
      outstanding: () => [],
      handOver: countingHandOver,
    };
    const bashYieldService = { enabled: true as const, jobsFor: () => jobs };
    const { ctx, session, agent } = setup({ bashYieldService });
    const switchEvent = session.append(V2_EVENT as any, {
      version: "sol-pi-v2",
      kind: "applied",
      mechanism: "momentum-switch",
      reason: "handoff",
      to: `${LUNA.provider}/${LUNA.id}`,
      strong: SOL,
      cheap: LUNA,
    });
    jobs.deliveries = () => [{ job: 1, launch: "l1", toolCallId: "bg-carrier", stint: String(switchEvent.seq), text: "job output" }];
    appendAssistant(session, LUNA, "cheap work", { tool: { id: "c9", name: "bash", arguments: "{}" } });
    appendToolResult(session, "c9", "cheap out");
    session.append(V2_EVENT as any, {
      version: "sol-pi-v2",
      kind: "applied",
      mechanism: "momentum-switch",
      reason: "handback",
      to: `${SOL.provider}/${SOL.id}`,
      strong: LUNA,
      cheap: SOL,
    });
    session.append("model/selection", { provider: SOL.provider, model: SOL.id });
    await preStep(ctx, agent, { provider: SOL.provider, model: SOL.id });
    await flush(4);
    expect(sessionEvents(session, V2_EVENT).some((e: any) => e.data?.mechanism === "handback-note")).toBe(true);
    expect(sessionEvents(session, V2_EVENT).some((e: any) => e.data?.mechanism === "handback-note-applied")).toBe(true);
    expect(handOverCalls).toBe(0);
  });

  it("records images as durable measured work and appends the quality rule to the cheap prompt", async () => {
    const { ctx, session, agent, sections } = setup({ model: SOL });
    appendUser(session, "Render the image.");
    appendAssistant(session, SOL, "reading", { tool: { id: "v1", name: "read", arguments: "{}" } });
    appendToolResult(session, "v1", "image result", { image: { id: "img1" } });
    await preStep(ctx, agent);
    await flush(6);
    expect(
      sessionEvents(session, V2_EVENT).some(
        (e: any) => e.data?.mechanism === "measured-work" && e.data?.reason === "image",
      ),
    ).toBe(true);
    // A resumed session with an active hand-off restores measured work from the durable record.
    session.append("model/selection", { provider: LUNA.provider, model: LUNA.id });
    session.append(V2_EVENT as any, {
      version: "sol-pi-v2",
      kind: "applied",
      mechanism: "momentum-switch",
      reason: "handoff",
      to: `${LUNA.provider}/${LUNA.id}`,
      strong: SOL,
      cheap: LUNA,
    });
    const resumedCtx = new FakeContext();
    const resumedLlm = fakeLlm();
    resumedCtx.provide("llm", resumedLlm);
    const resumedSections: any[] = [];
    resumedCtx.provide("systemPrompt", { section: (d: any) => { resumedSections.push(d); return () => {}; } });
    const resumedAgent = makeAgent(session, LUNA);
    resumedCtx.provide("agents", { list: () => [resumedAgent] });
    session.onEvent = (s, event) => {
      for (const listener of resumedCtx.listeners.get("session/event") ?? []) listener(s, event);
    };
    apply(resumedCtx as any, {});
    await preStep(resumedCtx, resumedAgent, { provider: LUNA.provider, model: LUNA.id });
    await flush(4);
    const prompt = resumedSections[0].text({
      session,
      modelSelection: { provider: LUNA.provider, model: LUNA.id },
    });
    expect(prompt).toContain("You have taken over this session");
    expect(prompt).toContain("quality, exactness or looks");
  });

  it("retries failed hand-back notes up to three durable attempts across plugin restarts", async () => {
    const session = new TestSession("retry-session", "/work");
    const add = (m: any) => session.append("assistant/message", { turn: 1, step: 1, message: m, stream: [] });
    const addResult = (id: string) =>
      session.append("tool/result", {
        turn: 1,
        step: 1,
        message: { id: `t${id}`, role: "tool", content: [{ type: "text", text: "ok" }], source: { kind: "tool", callId: id }, toolCallId: id },
      });
    add({ id: "s1", role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", arguments: "{}" }], source: { kind: "model", provider: SOL.provider, model: SOL.id } });
    addResult("c1");
    session.append(V2_EVENT as any, {
      version: "sol-pi-v2",
      kind: "applied",
      mechanism: "momentum-switch",
      reason: "handoff",
      to: `${LUNA.provider}/${LUNA.id}`,
      strong: SOL,
      cheap: LUNA,
    });
    add({ id: "l1", role: "assistant", content: [{ type: "tool-call", id: "c2", name: "bash", arguments: "{}" }], source: { kind: "model", provider: LUNA.provider, model: LUNA.id } });
    addResult("c2");
    session.append(V2_EVENT as any, {
      version: "sol-pi-v2",
      kind: "applied",
      mechanism: "momentum-switch",
      reason: "handback",
      to: `${SOL.provider}/${SOL.id}`,
      strong: SOL,
      cheap: LUNA,
    });

    let noteCalls = 0;
    for (let round = 0; round < 5; round++) {
      const ctx = new FakeContext();
      const llm = fakeLlm((options) => {
        if (options.system === HANDBACK_NOTE_SYSTEM) {
          noteCalls++;
          throw new Error("offline");
        }
        return "OK";
      });
      ctx.provide("llm", llm);
      const agent = makeAgent(session, SOL);
      ctx.provide("agents", { list: () => [agent] });
      session.onEvent = (s, event) => {
        for (const listener of ctx.listeners.get("session/event") ?? []) listener(s, event);
      };
      apply(ctx as any, {});
      await preStep(ctx, agent, { provider: SOL.provider, model: SOL.id });
      await flush(2);
    }
    expect(noteCalls).toBe(3);
    expect(
      sessionEvents(session, V2_EVENT).filter((e: any) => e.data?.mechanism === "handback-note-attempt"),
    ).toHaveLength(3);
  });

  it("resolves preset compaction before host compaction", () => {
    const ctx = new FakeContext();
    const preset = { compactIfNeeded: async () => null };
    const host = { compactIfNeeded: async () => null };
    ctx.provide("compaction", host);
    ctx.provide("agentPresets", { serviceFor: (_agent: unknown, name: string) => (name === "compaction" ? preset : undefined) });
    expect(resolveCompactionService(ctx as any, {})).toBe(preset);
    const ctx2 = new FakeContext();
    ctx2.provide("compaction", host);
    expect(resolveCompactionService(ctx2 as any, {})).toBe(host);
  });
});
