import { describe, expect, it } from "vitest";
import { createController, measuredInstructions } from "../src/v2-handoff/controller.js";
import {
  CLAUDE_RETURN_INSTRUCTIONS,
  CHEAP_NOTE,
  HANDBACK_NOTE_SYSTEM,
  JUDGE_INSTRUCTIONS,
  MEASURED_CHEAP_NOTE,
  NO_NOTE,
  NOTE_HEAD,
  REVIEW_NOTE,
  RETURN_INSTRUCTIONS,
} from "../src/v2-handoff/instructions.js";
import { SUMMARY_SYSTEM } from "../src/v2-handoff/policy.js";
import { handoffsOf } from "../src/v2-handoff/session.js";

const SOL = { provider: "openai", id: "gpt-6.1-sol", api: "openai-responses", cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 }, contextWindow: 272000, input: ["text", "image"] };
const LUNA = { ...SOL, id: "gpt-6-luna", cost: { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.2 } };
const OPUS = { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages", cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, contextWindow: 1000000, input: ["text", "image"] };
const HAIKU = { ...OPUS, id: "claude-haiku-5-5", cost: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }, contextWindow: 200000 };
const OTHER = { provider: "elsewhere", id: "tiny", api: "anthropic-messages", cost: { input: 0.01, output: 0.01 }, contextWindow: 200000 };
const models = [SOL, LUNA, OPUS, HAIKU, OTHER];
const registry = (items: any[] = models) => ({
  getAvailable: () => items,
  find: (p: string, id: string) => items.find((m) => m.provider === p && m.id === id),
  hasConfiguredAuth: () => true,
});
const tick = () => new Promise((r) => setTimeout(r, 0));

const asst = (tools = 1, timestamp = 2) => ({
  role: "assistant",
  content: tools ? [{ type: "toolCall", id: "x", name: "bash", arguments: { command: "ls" } }] : [{ type: "text", text: "done" }],
  timestamp,
});
const result = (id = "x", timestamp = 3) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "bash",
  content: [{ type: "text", text: "ok" }],
  timestamp,
});

function harness(model: any = SOL, opts: any = {}, entries: any[] = []) {
  let seq = entries.length;
  const ctx: any = {
    model,
    mode: "print",
    cwd: "/nonexistent",
    sessionManager: { getBranch: () => entries },
    ui: { notify: (...args: any[]) => notices.push(args), setStatus: () => {} },
    modelRegistry: registry(),
  };
  const logs: any[] = [];
  const notices: any[] = [];
  const set: any[] = [];
  const sent: any[] = [];
  const pi: any = {
    logs,
    entries,
    appendEntry(customType: string, data: any) {
      logs.push({ customType, data });
      const entry = { type: "custom", customType, id: `e${seq++}`, data };
      entries.push(entry);
      return entry;
    },
    setModel: async (m: any) => {
      set.push(m.id);
      ctx.model = m;
      entries.push({ type: "model_change", id: `e${seq++}`, provider: m.provider, modelId: m.id });
      return true;
    },
    getThinkingLevel: () => opts.thinkingLevel,
    setThinkingLevel: (level: string) => {
      opts.thinkingLevel = level;
    },
    sendUserMessage: (content: string, options: any) => sent.push({ content, options }),
  };
  let controller: any;
  let currentEntries = entries;
  ctx.sessionManager.getBranch = () => entries;
  controller = createController(pi, opts);
  const turn = (t: number, m = ctx.model) => {
    const msg = {
      role: "assistant",
      provider: m.provider,
      model: m.id,
      timestamp: t,
      content: [{ type: "toolCall", id: `tool-${t}`, name: "bash", arguments: { command: "check" } }],
    };
    entries.push({ type: "message", id: `e${seq++}`, message: msg });
    entries.push({
      type: "message",
      id: `e${seq++}`,
      message: { role: "toolResult", toolCallId: `tool-${t}`, timestamp: t + 0.1, content: [{ type: "text", text: `result ${t}` }] },
    });
    return msg;
  };
  return { pi, ctx, entries, logs, notices, set, sent, c: controller, turn };
}

async function startStint(h: any) {
  h.turn(1);
  h.c.state.want = "handoff";
  await h.c.switchAtTurnEnd(h.ctx, {});
  h.turn(2);
  h.turn(3);
}
async function finishStint(h: any) {
  h.c.state.want = "handback";
  await h.c.switchAtTurnEnd(h.ctx, {});
}

describe("SoL-Pi v2 controller parity", () => {
  it("judges from the 10th call every 10 calls and switches at turn end on approval", async () => {
    const calls: any[] = [];
    const h = harness(SOL, {
      callCheap: async (_: any, model: any, args: any) => {
        calls.push({ model: model.id, args });
        return { ok: true, text: 'Sure. {"handoff": true, "phase": "running tests", "reason": "routine"}', usage: { input: 1000, output: 50 } };
      },
    });
    const ev = { message: asst(), context: { contextEntries: [{ messages: [] }] } };
    for (let k = 0; k < 9; k++) h.c.maybeJudge(h.ctx, ev);
    await tick();
    expect(calls).toHaveLength(0);
    h.c.maybeJudge(h.ctx, ev);
    await tick();
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe(LUNA.id);
    expect(calls[0].args.user).toMatch(/^TASK GIVEN TO THE AGENT:/);
    expect(calls[0].args.system).toBe(JUDGE_INSTRUCTIONS);
    expect(h.c.state.want).toBe("handoff");
    await h.c.switchAtTurnEnd(h.ctx, ev);
    expect(h.set).toEqual([LUNA.id]);
    h.c.maybeJudge(h.ctx, ev);
    await tick();
    expect(calls).toHaveLength(1);
    await h.c.onAgentEnd(h.ctx);
    expect(h.set).toEqual([LUNA.id, SOL.id]);
  });

  it("hands back on Claude when the cheap model ends a turn without a note fold", async () => {
    const calls: string[] = [];
    const h = harness(OPUS, {
      callCheap: async (_: any, model: any, args: any) => {
        calls.push(model.id);
        return {
          ok: true,
          usage: { input: 1000, output: 50 },
          text: args.system.startsWith("You decide when")
            ? '{"handoff": true, "phase": "p", "reason": "r"}'
            : "<summary>ok</summary>",
        };
      },
    });
    const ev = { message: asst(), context: { contextEntries: [{ messages: [] }] } };
    for (let k = 0; k < 10; k++) h.c.maybeJudge(h.ctx, ev);
    await tick();
    await tick();
    await h.c.switchAtTurnEnd(h.ctx, ev);
    expect(h.set).toEqual([HAIKU.id]);
    await h.c.switchAtTurnEnd(h.ctx, ev);
    expect(h.set).toEqual([HAIKU.id]);
    await h.c.switchAtTurnEnd(h.ctx, { ...ev, message: asst(0) });
    expect(h.set).toEqual([HAIKU.id, OPUS.id]);
    await h.c.onAgentEnd(h.ctx);
    expect(h.set).toHaveLength(2);
  });

  it("default return judges check every ten calls and failed returns hand back", async () => {
    for (const main of [SOL, OPUS] as const) {
      const cheap = main === OPUS ? HAIKU : LUNA;
      const calls: any[] = [];
      let back = false;
      let failBack = false;
      const h = harness(main, {
        callCheap: async (_: any, model: any, args: any) => {
          calls.push({ model: model.id, system: args.system });
          if (failBack && args.system !== SUMMARY_SYSTEM && args.system !== HANDBACK_NOTE_SYSTEM && args.system.includes("cheap")) return { ok: false, error: "timeout" };
          const isJudge = [JUDGE_INSTRUCTIONS, RETURN_INSTRUCTIONS, CLAUDE_RETURN_INSTRUCTIONS].includes(args.system);
          const text = isJudge
            ? args.system === JUDGE_INSTRUCTIONS
              ? '{"handoff": true, "phase": "p", "reason": "r"}'
              : `{"handback": ${back}, "phase": "p", "reason": "r"}`
            : "<summary>ok</summary>";
          return { ok: true, text, usage: { input: 1000, output: 50 } };
        },
      });
      const ev = { message: asst(), context: { contextEntries: [{ messages: [] }] } };
      for (let k = 0; k < 10; k++) h.c.maybeJudge(h.ctx, ev);
      await tick();
      await tick();
      await h.c.switchAtTurnEnd(h.ctx, ev);
      expect(h.set).toEqual([cheap.id]);
      for (let k = 0; k < 9; k++) h.c.maybeJudge(h.ctx, ev);
      await tick();
      expect(calls).toHaveLength(1);
      h.c.maybeJudge(h.ctx, ev);
      await tick();
      await tick();
      expect(calls.at(-1).system).toBe(main === OPUS ? CLAUDE_RETURN_INSTRUCTIONS : RETURN_INSTRUCTIONS);
      expect(h.c.state.want).toBeNull();
      back = true;
      for (let k = 0; k < 10; k++) h.c.maybeJudge(h.ctx, ev);
      await tick();
      await tick();
      await h.c.switchAtTurnEnd(h.ctx, ev);
      expect(h.set).toEqual([cheap.id, main.id]);
      failBack = true;
      const h2 = harness(main, {
        callCheap: async () => ({ ok: false, error: "timeout" }),
      });
      await startStint(h2);
      for (let k = 0; k < 10; k++) h2.c.maybeJudge(h2.ctx, ev);
      await tick();
      await tick();
      expect(h2.c.state.want).toBe("handback");
    }
  });

  it("injects the cheap note on the cheap model's requests and logs it once per stint", async () => {
    for (const main of [SOL, OPUS] as const) {
      const h = harness(main, { callCheap: async () => ({ ok: true, text: "<summary>ok</summary>" }) });
      const anth = { model: "m", system: [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hi" }] };
      const resp = { model: "m", input: [{ role: "developer", content: "SYS" }, { role: "user", content: [{ type: "input_text", text: "hi" }] }] };
      const payload = main === OPUS ? anth : resp;
      expect(h.c.cheapNote({ payload })).toBeUndefined();
      await startStint(h);
      const out = h.c.cheapNote({ payload });
      if (main === OPUS) {
        expect(out.system[0]).toEqual(anth.system[0]);
        expect(out.system.at(-1)).toEqual({ type: "text", text: CHEAP_NOTE });
      } else {
        expect(out.input[0]).toEqual(resp.input[0]);
        expect(out.input[1]).toEqual({ role: "developer", content: CHEAP_NOTE });
      }
      expect(h.logs.filter((l) => l.data?.mechanism === "cheap-note")).toHaveLength(1);
      await finishStint(h);
      expect(h.c.cheapNote({ payload })).toBeUndefined();
    }
  });

  it("replaces finished cheap stints with notes written by the recorded cheap model", async () => {
    const calls: any[] = [];
    const h = harness(SOL, {
      callCheap: async (_: any, model: any, args: any) => {
        calls.push({ model: model.id, args });
        return { ok: true, text: "Done: ran steps 2 and 3. State: half done.", usage: { input: 500, output: 80 } };
      },
    });
    const a = (t: number, model: any = SOL) => ({ role: "assistant", provider: model.provider, model: model.id, timestamp: t, content: [{ type: "toolCall", id: `c${t}`, name: "bash", arguments: { command: `step ${t}` } }] });
    const r = (t: number) => ({ role: "toolResult", toolCallId: `c${t}`, toolName: "bash", timestamp: t + 0.5, content: [{ type: "text", text: `out ${t}` }] });
    const add = (m: any) => h.entries.push({ type: "message", id: `m${h.entries.length}`, message: m });
    add({ role: "user", timestamp: 0, content: [{ type: "text", text: "task" }] });
    add(a(1)); add(r(1)); add(a(2)); add(r(2));
    h.entries.push({ type: "custom", id: "sw1", customType: "sol-pi-v2", data: { mechanism: "momentum-switch", reason: "handoff", to: `${LUNA.provider}/${LUNA.id}`, strong: SOL, cheap: LUNA } });
    add(a(3, LUNA)); add(r(3)); add(a(4, LUNA)); add(r(4));
    h.entries.push({ type: "custom", id: "sw2", customType: "sol-pi-v2", data: { mechanism: "momentum-switch", reason: "handback", to: `${SOL.provider}/${SOL.id}`, strong: SOL, cheap: LUNA } });
    add(a(5)); add(r(5));
    const msgs = h.entries.filter((e) => e.type === "message").map((e) => e.message);
    const view = await h.c.handBackView({ messages: msgs }, h.ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe(LUNA.id);
    expect(calls[0].args.system).toBe(HANDBACK_NOTE_SYSTEM);
    expect(calls[0].args.user).toMatch(/step 3/);
    expect(calls[0].args.user).not.toMatch(/step 2|step 5/);
    const out = view.messages;
    expect(out.slice(0, 5)).toEqual(msgs.slice(0, 5));
    expect(out[5].role).toBe("user");
    expect(out[5].content[0].text.startsWith(NOTE_HEAD)).toBe(true);
    expect(out[5].content[0].text).toMatch(/half done/);
    expect(out.slice(6, 8)).toEqual(msgs.slice(9, 11));
    expect(out).toHaveLength(8);
    const again = await h.c.handBackView({ messages: msgs }, h.ctx);
    expect(calls).toHaveLength(1);
    expect(again.messages).toEqual(out);
  });

  it("caps note attempts at three durable attempts and shows NO_NOTE on Claude after exhaustion", async () => {
    for (const main of [SOL, OPUS] as const) {
      const cheap = main === OPUS ? HAIKU : LUNA;
      let calls = 0;
      const entries: any[] = [];
      const add = (m: any) => entries.push({ type: "message", id: `m${entries.length}`, message: m });
      const a = (t: number, model: any) => ({ role: "assistant", provider: model.provider, model: model.id, timestamp: t, content: [{ type: "toolCall", id: `c${t}`, name: "bash", arguments: { command: `step ${t}` } }] });
      const r = (t: number) => ({ role: "toolResult", toolCallId: `c${t}`, toolName: "bash", timestamp: t + 0.5, content: [{ type: "text", text: `out ${t}` }] });
      add(a(1, main)); add(r(1));
      entries.push({ type: "custom", id: "h1", customType: "sol-pi-v2", data: { mechanism: "momentum-switch", reason: "handoff", to: `${cheap.provider}/${cheap.id}`, strong: main, cheap } });
      add(a(2, cheap)); add(r(2));
      entries.push({ type: "custom", id: "h2", customType: "sol-pi-v2", data: { mechanism: "momentum-switch", reason: "handback", to: `${main.provider}/${main.id}`, strong: main, cheap } });
      const msgs = entries.filter((e) => e.type === "message").map((e) => e.message);
      const opts = { callCheap: async () => { calls++; return { ok: false, error: "timeout", usage: { output: 1 } }; } };
      for (let n = 0; n < 5; n++) {
        const h = harness(main, opts, entries);
        const view = await h.c.handBackView({ messages: msgs }, h.ctx);
        if (main === OPUS && n >= 0) {
          expect(view?.messages.at(-1).content[0].text.endsWith(NO_NOTE)).toBe(true);
        } else if (main === SOL) {
          expect(view).toBeUndefined();
        }
      }
      expect(calls).toBe(3);
    }
  });

  it("hands the work back and queues a review on measured work, restoring the strong thinking level", async () => {
    for (const gpu of [true, false]) {
      const h = harness(SOL, { gpu, thinkingLevel: "xhigh", callCheap: async () => ({ ok: true, text: "note" }) });
      await startStint(h);
      const strongLevel = h.pi.getThinkingLevel();
      if (gpu) {
        // Pi applies the settings level on setModel; restore after switch back.
        h.pi.getThinkingLevel = () => (h.ctx.model.id === SOL.id ? strongLevel : "medium");
        h.pi.setThinkingLevel = (level: string) => {
          h.pi.getThinkingLevel = () => level;
        };
        h.pi.setModel = async (m: any) => {
          h.set.push(m.id);
          h.ctx.model = m;
          h.pi.getThinkingLevel = () => "medium";
          return true;
        };
      }
      const stop = { role: "assistant", provider: h.ctx.model.provider, model: h.ctx.model.id, timestamp: 9, stopReason: "stop", content: [{ type: "text", text: "Done." }] };
      const sentBefore = h.sent.length;
      await h.c.switchAtTurnEnd(h.ctx, { message: stop });
      if (gpu) {
        expect(h.ctx.model.id).toBe(SOL.id);
        expect(h.sent.slice(sentBefore)).toEqual([{ content: REVIEW_NOTE, options: { deliverAs: "followUp" } }]);
        expect(h.pi.getThinkingLevel()).toBe("xhigh");
      } else {
        expect(h.ctx.model.id).toBe(LUNA.id);
        expect(h.sent).toHaveLength(0);
      }
    }
  });

  it("records an image as durable measured work and sends the quality note/images to judges", async () => {
    const calls: any[] = [];
    const h = harness(SOL, {
      gpu: false,
      callCheap: async (_: any, _m: any, args: any) => {
        calls.push(args);
        return { ok: true, text: '{"handoff": false, "phase": "p", "reason": "r"}' };
      },
    });
    const seeing = { ...SOL, input: ["text", "image"] };
    h.ctx.model = seeing;
    const img = (n: number) => ({ type: "image", data: `IMG${n}`, mimeType: "image/png" });
    const msgs: any[] = [{ role: "user", content: [{ type: "text", text: "task" }] }];
    for (let t = 1; t <= 6; t++) {
      msgs.push(
        { role: "assistant", content: [{ type: "toolCall", id: `c${t}`, name: "read", arguments: { path: `f${t}.png` } }] },
        { role: "toolResult", toolCallId: `c${t}`, toolName: "read", content: [{ type: "text", text: `file ${t}` }, img(t)] },
      );
    }
    h.c.noteImages({ context: { contextEntries: [{ messages: msgs }] } });
    expect(h.c.state.sawImage).toBe(true);
    expect(h.logs.filter((l) => l.data?.mechanism === "measured-work")).toHaveLength(1);
    for (let k = 0; k < 10; k++) h.c.maybeJudge(h.ctx, { message: asst(), context: { contextEntries: [{ messages: msgs }] } });
    await tick();
    await tick();
    expect(calls[0].system).toBe(measuredInstructions(JUDGE_INSTRUCTIONS));
    expect(calls[0].images.map((i: any) => i.data)).toEqual(["IMG3", "IMG4", "IMG5", "IMG6"]);
    expect(calls[0].user).toMatch(/IMAGES: the 4 most recent images/);
    h.c.state.main = SOL;
    const payload = { input: [{ role: "developer", content: "sys" }, { role: "user", content: "task" }] };
    const out = h.c.cheapNote({ payload });
    expect(out.input[1].content).toBe(CHEAP_NOTE + MEASURED_CHEAP_NOTE);
  });

  it("restores handoff cadence, pending returns and note attempts across processes", async () => {
    const entries: any[] = [];
    const add = (m: any) => entries.push({ type: "message", id: `m${entries.length}`, message: m });
    for (let i = 0; i < 15; i++)
      add({ role: "assistant", provider: SOL.provider, model: SOL.id, timestamp: 100 + i, content: [{ type: "toolCall", id: `c${i}`, name: "bash", arguments: { command: "ls" } }] });
    entries.push({ type: "custom", customType: "sol-pi-v2", data: { mechanism: "handoff-judge", calls: 10, handoff: false, model: { provider: SOL.provider, id: SOL.id }, epoch: 0 } });
    const calls: any[] = [];
    const h = harness(SOL, {
      callCheap: async (_: any, m: any, args: any) => {
        calls.push(args);
        return { ok: true, text: '{"handoff": false}' };
      },
    }, entries);
    await h.c.handBackView({ messages: entries.filter((e) => e.type === "message").map((e) => e.message) }, h.ctx);
    expect(h.c.state.calls).toBe(15);
    expect(h.c.state.judgedAt).toBe(10);
    const ev = { message: asst(), context: { contextEntries: [{ messages: [] }] } };
    for (let k = 0; k < 4; k++) h.c.maybeJudge(h.ctx, ev);
    await tick();
    expect(calls).toHaveLength(0);
    h.c.maybeJudge(h.ctx, ev);
    await tick();
    await tick();
    expect(calls).toHaveLength(1);
  });

  it("drops stale judge decisions after manual model selection and handles stale contexts", async () => {
    let finish: any;
    const h = harness(SOL, { callCheap: () => new Promise((r) => { finish = r; }) });
    for (let i = 1; i <= 10; i++) h.c.maybeJudge(h.ctx, { message: h.turn(i) });
    await tick();
    expect(finish).toBeTypeOf("function");
    const opus = registry().find(OPUS.provider, OPUS.id);
    h.ctx.model = opus;
    h.c.modelSelected({ model: opus, source: "set" });
    finish({ ok: true, text: '{"handoff": true}' });
    await tick();
    expect(h.c.state.want).toBeNull();
    expect(h.logs.filter((l) => l.data?.mechanism === "handoff-judge").at(-1).data.stale).toBe(true);
  });

  it("records a hand-off with its strong/cheap models and restores an active cheap stint", async () => {
    const h = harness(OPUS, { callCheap: async () => ({ ok: true, text: "note" }) });
    await startStint(h);
    const active = handoffsOf(h.entries).active;
    expect(active?.strong).toEqual({ provider: OPUS.provider, id: OPUS.id });
    expect(active?.cheap).toEqual({ provider: HAIKU.provider, id: HAIKU.id });
    const resumed = harness(HAIKU, {}, h.entries);
    resumed.c.restoreHandoff(resumed.ctx);
    resumed.c.restoreCadence(resumed.ctx);
    expect(resumed.c.state.main?.id).toBe(OPUS.id);
    expect(resumed.c.state.backCalls).toBe(1 + (active?.keys.size ?? 0));
  });

  it("handles priced compaction prompt behavior and summary-only compaction prompts", async () => {
    const calls: any[] = [];
    const h = harness(SOL, {
      callCheap: async (_: any, _m: any, args: any) => {
        calls.push(args);
        return { ok: true, text: "<summary>Full range.</summary>", usage: { input: 5, output: 5 } };
      },
    });
    const out = await h.c.onBeforeCompact(
      {
        preparation: {
          firstKeptEntryId: "tail",
          messagesToSummarize: [asst(1)],
          turnPrefixMessages: [asst(2)],
          previousSummary: "Earlier work.",
          tokensBefore: 1000,
        },
      },
      h.ctx,
    );
    expect(out.compaction.summary).toContain("Full range.");
    expect(calls[0].system).not.toMatch(/KEEP|CUT|DECLINE/);
    expect(calls[0].system).toMatch(/whole range/i);
    expect(calls[0].user).toContain("Earlier work.");
    expect(SUMMARY_SYSTEM).toMatch(/KEEP/);
    expect(SUMMARY_SYSTEM).toMatch(/DECLINE/);
  });

  it("cancels pending handoffs on manual selection and logs model override warnings once", async () => {
    const h = harness(SOL, { callCheap: async () => ({ ok: true, text: "<summary>ok</summary>" }) });
    h.c.state.want = "handoff";
    const opus = registry().find(OPUS.provider, OPUS.id);
    h.ctx.model = opus;
    expect(h.c.modelSelected({ model: opus, source: "set" })).toBe(true);
    expect(h.c.state.want).toBeNull();
    expect(h.logs.some((l) => l.data?.mechanism === "model-selection")).toBe(true);

    const old = process.env.SOLPI_HANDOFF_MODEL;
    process.env.SOLPI_HANDOFF_MODEL = "openai/does-not-exist";
    try {
      const h2 = harness(SOL, { callCheap: async () => ({ ok: true, text: "<summary>ok</summary>" }) });
      h2.ctx.mode = "tui";
      h2.c.configure(h2.ctx);
      h2.c.configure(h2.ctx);
      const logs = h2.logs.filter((l) => l.data?.mechanism === "model-override");
      expect(logs).toHaveLength(1);
      expect(logs[0].data.variable).toBe("SOLPI_HANDOFF_MODEL");
      expect(h2.notices).toHaveLength(1);
    } finally {
      if (old === undefined) delete process.env.SOLPI_HANDOFF_MODEL;
      else process.env.SOLPI_HANDOFF_MODEL = old;
    }
  });
});
