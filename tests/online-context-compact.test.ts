import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  analyzePlanTransition,
  apply,
  DEFAULT_COMPACTION_ECONOMICS,
  decideCompaction,
  estimateProjectedCompactionTokens,
  estimateRemainingRequests,
  formatPlanSnapshot,
  initialOnlineState,
  ONLINE_STATE_ENTRY,
  parsePlanSteps,
  projectedEntryTokens,
  recordBoundary,
  recordCompaction,
  recordCompletedPlanHandoff,
  recordCorrection,
  recordProviderRequest,
  restoreOnlineState,
  type PlanStep,
} from "../src/online-context-compact/index.js";
import { appendOnlineState } from "../src/online-context-compact/state.js";
import { estimateMessageTokens } from "../src/online-context-compact/projection.js";
import {
  FakeContext,
  FakeSession,
  cleanupDirs,
  fakeAgent,
  messageFor,
  runTool,
  tempDir,
  textOf,
  toolMessage,
  withDshHome,
} from "./helpers.js";

const dirs: string[] = [];
let home: string;
let restoreHome: () => void;

beforeEach(async () => {
  home = await tempDir("sol-pi-occ-home-");
  dirs.push(home);
  restoreHome = withDshHome(home);
});

afterEach(async () => {
  restoreHome();
  await cleanupDirs(dirs);
});

function decision(overrides: Partial<Parameters<typeof decideCompaction>[0]> = {}) {
  return decideCompaction({
    writeTokens: 80_000,
    archiveTokens: 60_000,
    memoTokens: 1_000,
    contextTokens: 80_000,
    completedBoundaryRequestCounts: [4, 6, 5],
    remainingBoundaries: 4,
    averageContextTokenIncrement: 2_000,
    contextWindowTokens: 200_000,
    priorCompactionCount: 0,
    carriedDebtTokens: 0,
    cacheDebtRepaymentTokens: 0,
    cacheWriteReadRatio: 1,
    economics: DEFAULT_COMPACTION_ECONOMICS,
    ...overrides,
  });
}

describe("Online Context Compact economics", () => {
  it("estimates the remaining request horizon from completed boundaries", () => {
    expect(estimateRemainingRequests({
      completedBoundaryRequestCounts: [4, 6, 5],
      remainingBoundaries: 3,
      scale: 1,
      standardDeviationK: 0,
      contextTokens: 100_000,
      contextWindowTokens: 200_000,
      averageContextTokenIncrement: 5_000,
    })).toMatchObject({
      requestsPerBoundaryMean: 5,
      expectedRemainingRequests: 16,
      windowRequestUpperBound: 20,
    });
  });

  it("rejects a compaction that cannot remove more than its summary", () => {
    expect(decision({ archiveTokens: 500, memoTokens: 1_000 })).toMatchObject({
      compact: false,
      reason: "non_positive_saving",
    });
  });

  it("compacts when the economic breakeven fits the remaining horizon", () => {
    expect(decision()).toMatchObject({ compact: true, reason: "economic" });
  });

  it("uses window protection even when the ordinary economic gate defers", () => {
    expect(decision({
      contextTokens: 195_000,
      cacheWriteReadRatio: 100,
      economics: { ...DEFAULT_COMPACTION_ECONOMICS, windowReserveTokens: 10_000 },
    })).toMatchObject({ compact: true, reason: "window_protection" });
  });

  it("defers when no cache ratio is available", () => {
    expect(decision({ cacheWriteReadRatio: null })).toMatchObject({
      compact: false,
      reason: "cache_ratio_unavailable",
    });
  });

  it("charges carried debt only after the first compaction", () => {
    const result = decision({ priorCompactionCount: 1, cacheWriteReadRatio: 2, carriedDebtTokens: 2_000_000 });
    expect(result.compact).toBe(false);
    expect(result.reason).toBe("deferred_carried_debt");
    expect(result.combinedBreakevenRequests).toBeGreaterThan(result.breakevenRequests ?? 0);
  });

  it("prices carried debt against savings from every active compaction", () => {
    const result = decision({
      writeTokens: 500,
      archiveTokens: 200,
      memoTokens: 100,
      priorCompactionCount: 1,
      cacheWriteReadRatio: 2,
      carriedDebtTokens: 1_000,
      cacheDebtRepaymentTokens: 200,
    });
    expect(result.postCompactionTokens).toBe(400);
    expect(result.breakevenRequests).toBe(4);
    expect(result.combinedBreakevenRequests).toBeCloseTo(14 / 3);
  });

  it("cools down economic compaction within two requests of the last compaction", () => {
    expect(decision({ priorCompactionCount: 1, requestsSinceLastCompaction: 1 })).toMatchObject({
      compact: false,
      reason: "deferred_post_compaction_cooldown",
    });
  });

  it("allows economic compaction once the cooldown window has passed and skips it under window protection", () => {
    expect(decision({ priorCompactionCount: 1, requestsSinceLastCompaction: 2 })).toMatchObject({
      compact: true,
      reason: "economic",
    });
    expect(decision({
      priorCompactionCount: 1,
      requestsSinceLastCompaction: 1,
      contextTokens: 195_000,
      cacheWriteReadRatio: 100,
      economics: { ...DEFAULT_COMPACTION_ECONOMICS, windowReserveTokens: 10_000 },
    })).toMatchObject({ compact: true, reason: "window_protection" });
  });
});

describe("Online Context Compact plans and state", () => {
  const OPEN = [{ id: "build", goal: "build it", status: "in_progress" }] as const satisfies readonly PlanStep[];
  const DONE = [{ id: "build", goal: "build it", status: "completed" }] as const satisfies readonly PlanStep[];
  const PROGRESS = {
    stepId: "inspect",
    goal: "inspect the implementation",
    filesChanged: ["src/a.ts"],
    verification: ["targeted test passed"],
    decisions: ["keep the change small"],
    nextWork: ["verify the change"],
  };
  const PLAN = [
    { id: "inspect", goal: "inspect the implementation", status: "completed" as const },
    { id: "verify", goal: "verify the change", status: "in_progress" as const },
  ];

  it("parses and transitions plans", () => {
    expect(parsePlanSteps([])).toEqual([]);
    expect(parsePlanSteps([{ goal: "missing id", status: "pending" }])).toBeUndefined();
    expect(parsePlanSteps([{ id: "x", goal: "x", status: "unknown" }])).toBeUndefined();
    expect(parsePlanSteps([{ id: "x", goal: "a", status: "pending" }, { id: "x", goal: "b", status: "pending" }])).toBeUndefined();
    expect(analyzePlanTransition(OPEN, DONE).completedSteps).toEqual(DONE);
    expect(analyzePlanTransition(DONE, DONE).completedSteps).toEqual([]);
    expect(analyzePlanTransition([], DONE).completedSteps).toEqual([]);
    const transition = analyzePlanTransition(
      [{ id: "a", goal: "old", status: "in_progress" }],
      [
        { id: "a", goal: "new", status: "in_progress" },
        { id: "b", goal: "second", status: "in_progress" },
      ],
    );
    expect(transition.advice.join("\n")).toContain("changed goal");
    expect(transition.advice.join("\n")).toContain("at most one");
    expect(formatPlanSnapshot(OPEN)).toContain('<sol-pi-plan task_status="active">');
  });

  it("starts with disabled-by-default empty state", () => {
    expect(initialOnlineState()).toEqual({
      version: 1,
      epoch: 0,
      plan: [],
      pendingProgress: [],
      requestCount: 0,
      lastCompactionRequestCount: null,
      lastBoundaryRequestCount: 0,
      completedBoundaryRequestCounts: [],
      lastContextTokens: null,
      positiveContextDeltaTotal: 0,
      positiveContextDeltaCount: 0,
      nativeCompactionCount: 0,
      cacheDebtTokens: 0,
      cacheDebtRepaymentTokens: 0,
    });
  });

  it("restores the latest valid snapshot and ignores malformed tails", () => {
    const entries: any[] = [];
    const pi = { appendEntry: (customType: string, data?: unknown) => entries.push({ type: "custom", customType, data }) };
    const state = recordBoundary(recordProviderRequest(initialOnlineState(), 100), PLAN, PROGRESS);
    appendOnlineState(pi, state);
    entries.push({ type: "custom", customType: ONLINE_STATE_ENTRY, data: { version: 1, plan: "broken" } });
    expect(restoreOnlineState(entries)).toEqual(state);
  });

  it("counts requests, positive context growth, and cache-debt repayment", () => {
    const charged = { ...initialOnlineState(), cacheDebtTokens: 300, cacheDebtRepaymentTokens: 100 };
    const first = recordProviderRequest(charged, 1_000);
    const second = recordProviderRequest(first, 1_250);
    const third = recordProviderRequest(second, 900);
    expect(third).toMatchObject({
      requestCount: 3,
      lastContextTokens: 900,
      positiveContextDeltaTotal: 250,
      positiveContextDeltaCount: 1,
      cacheDebtTokens: 0,
      cacheDebtRepaymentTokens: 0,
    });
  });

  it("records boundary intervals, preserves history across compaction, and resets on correction/handoff", () => {
    let state = recordProviderRequest(initialOnlineState(), 100);
    state = recordProviderRequest(state, 200);
    state = recordBoundary(state, PLAN, PROGRESS);
    state = recordProviderRequest(state, 300);
    state = recordBoundary(state, PLAN, undefined);
    expect(state.completedBoundaryRequestCounts).toEqual([2, 1]);
    expect(state.pendingProgress).toEqual([PROGRESS]);

    const after = recordCompaction(state, { debtTokens: 1_200, repaymentTokens: 300 });
    expect(after).toMatchObject({
      epoch: 1,
      plan: PLAN,
      lastCompactionRequestCount: state.requestCount,
      lastBoundaryRequestCount: 3,
      completedBoundaryRequestCounts: [2, 1],
      lastContextTokens: null,
      pendingProgress: [],
      nativeCompactionCount: 1,
      cacheDebtTokens: 1_200,
      cacheDebtRepaymentTokens: 300,
    });
    const next = recordBoundary(recordProviderRequest(after, 1_000), PLAN, undefined);
    expect(next.completedBoundaryRequestCounts).toEqual([2, 1, 1]);

    const completed = { ...state, plan: PLAN.map((step) => ({ ...step, status: "completed" as const })) };
    expect(recordCompletedPlanHandoff(completed)).toMatchObject({
      plan: [], completedBoundaryRequestCounts: [], lastBoundaryRequestCount: state.requestCount, lastContextTokens: null,
    });
    expect(recordCompletedPlanHandoff(state)).toBe(state);
    expect(recordCorrection({ ...state, cacheDebtTokens: 900, cacheDebtRepaymentTokens: 300 })).toMatchObject({
      epoch: 1, plan: [], completedBoundaryRequestCounts: [], lastContextTokens: null,
      cacheDebtTokens: 0, cacheDebtRepaymentTokens: 0,
    });
  });

  it("prices projected entry tokens by identity and never falls back for dropped or ambiguous messages", () => {
    const user = messageFor("user", [{ type: "text", text: "x".repeat(8_000) }], "user-1");
    const assistant = messageFor("assistant", [{ type: "text", text: "y".repeat(2_000) }], "assistant-1");
    const tool = toolMessage("diagnostic line\n".repeat(500), "call-1", "tool-1");
    const entries = [
      { id: "e0", messages: [user] },
      { id: "e1", messages: [assistant] },
      { id: "e2", messages: [tool] },
    ];
    const projected = [
      user,
      assistant,
      { ...tool, content: [{ type: "text" as const, text: "short placeholder" }] },
    ];
    const sizes = projectedEntryTokens(entries, projected);
    expect(sizes.get("e2")).toBe(estimateMessageTokens(projected[2]!));
    expect(sizes.has("e0")).toBe(true);
    expect(projectedEntryTokens(entries, [user]).has("e2")).toBe(false);
    expect(projectedEntryTokens(entries, projected.slice(0, 2)).has("e2")).toBe(false);
    const duplicate = projectedEntryTokens(entries, [...projected, projected[2]!]);
    expect(duplicate.has("e2")).toBe(false);
  });

  it("estimates removable prefix tokens without counting system messages", () => {
    const system = messageFor("user", [{ type: "text", text: "system prompt ".repeat(400) }], "sys");
    const bigUser = messageFor("user", [{ type: "text", text: "u".repeat(8_000) }], "user-1");
    const assistant = messageFor("assistant", [{ type: "text", text: "a".repeat(8_000) }], "assistant-1");
    const entries = [
      { id: "sys", messages: [system] },
      { id: "u", messages: [bigUser] },
      { id: "a", messages: [assistant] },
    ];
    expect(estimateProjectedCompactionTokens(entries, 1)).toBeGreaterThan(1_000);
    expect(estimateProjectedCompactionTokens([{ id: "sys", messages: [system] }], 1)).toBe(0);
    const placeholder = { ...bigUser, content: [{ type: "text" as const, text: "small" }] };
    expect(estimateProjectedCompactionTokens(entries, 1, [system, placeholder, assistant]))
      .toBeLessThan(estimateProjectedCompactionTokens(entries, 1));
  });
});

describe("Online Context Compact plugin integration", () => {
  function setup() {
    const ctx = new FakeContext();
    const compactionCalls: any[] = [];
    const compaction = {
      async compactIfNeeded(agent: any, trigger: string, signal: AbortSignal) {
        compactionCalls.push({ agent, trigger, signal });
        return { ok: true };
      },
    };
    ctx.provide("compaction", compaction);
    ctx.provide("tools", ctx.tools);
    apply(ctx as any, { enabled: true, keepRecentTokens: 1, cacheWriteReadRatio: 0 });
    const session = new FakeSession("occ-session", join(home, "work"));
    session.appendMessage("user", [{ type: "text", text: "u".repeat(8_000) }], "user-1");
    session.appendMessage("assistant", [{ type: "text", text: "a".repeat(8_000) }], "assistant-1");
    session.contextWindow = 200_000;
    const agent = fakeAgent(session);
    return { ctx, compactionCalls, session, agent };
  }

  it("records plan boundaries and invokes compaction before the next request with a continuation reminder", async () => {
    const { ctx, compactionCalls, session, agent } = setup();
    const open = await runTool(ctx, "update_plan", {
      steps: [{ id: "build", goal: "build it", status: "in_progress" }, { id: "next", goal: "next", status: "pending" }],
    }, { agent, callId: "plan-open" });
    expect(open.result.isError).toBe(false);
    expect(open.value).toMatchObject({ boundary: false, completed_step_ids: [], task_status: "active" });
    expect(textOf(open.result.content)).toContain('<sol-pi-plan task_status="active">');

    const done = await runTool(ctx, "update_plan", {
      steps: [{ id: "build", goal: "build it", status: "completed" }, { id: "next", goal: "next", status: "pending" }],
      progress: { files_changed: ["src/a.ts"], verification: ["tests passed"], decisions: ["keep it small"] },
    }, { agent, callId: "plan-done" });
    expect(done.result.isError).toBe(false);
    expect(done.value).toMatchObject({
      boundary: true,
      completed_step_ids: ["build"],
      progress_recorded: true,
      task_status: "active",
    });
    session.appendToolResult("done", "plan-done", "plan-done-result", false);

    const savedPath = join(home, "sol-pi", "occ-session", "online-context-compact", "state.json");
    const saved = JSON.parse(await readFile(savedPath, "utf8")) as Record<string, unknown>;
    expect(saved).toMatchObject({
      plan: [{ id: "build", goal: "build it", status: "completed" }, { id: "next", goal: "next", status: "pending" }],
      completedBoundaryRequestCounts: [0],
      pendingProgress: [expect.objectContaining({ stepId: "build", verification: ["tests passed"] })],
    });

    const signal = new AbortController().signal;
    const next = await ctx.waterfall(
      "agent/pre-step",
      { agent, messages: [], turn: 1, step: 2, signal, modelSelection: { provider: "test", model: "test" } },
      async () => ({ kind: "enter", messages: [] }),
    );
    expect(compactionCalls).toHaveLength(1);
    expect(compactionCalls[0]).toMatchObject({
      trigger: "pressure",
      agent: { session },
    });
    expect(next.kind).toBe("enter");
    expect(next.messages).toHaveLength(1);
    expect(textOf(next.messages[0].content)).toContain("Online context compaction finished");
    const after = JSON.parse(await readFile(savedPath, "utf8")) as Record<string, unknown>;
    expect(after).toMatchObject({
      nativeCompactionCount: 1,
      pendingProgress: [],
      requestCount: 1,
      lastCompactionRequestCount: 0,
      cacheDebtRepaymentTokens: expect.any(Number),
    });
  });

  it("does not compact when the boundary tool result failed and does nothing when disabled", async () => {
    const { ctx, compactionCalls, session, agent } = setup();
    await runTool(ctx, "update_plan", {
      steps: [{ id: "build", goal: "build it", status: "in_progress" }],
    }, { agent, callId: "plan-open" });
    await runTool(ctx, "update_plan", {
      steps: [{ id: "build", goal: "build it", status: "completed" }],
    }, { agent, callId: "plan-done" });
    session.appendToolResult("failed", "plan-done", "failed-result", true);
    const signal = new AbortController().signal;
    await ctx.waterfall(
      "agent/pre-step",
      { agent, messages: [], turn: 1, step: 2, signal, modelSelection: { provider: "test", model: "test" } },
      async () => ({ kind: "enter", messages: [] }),
    );
    expect(compactionCalls).toHaveLength(0);

    const disabled = new FakeContext();
    apply(disabled as any, { enabled: false });
    expect(disabled.tools.registered).toEqual([]);
    expect(disabled.listeners.get("agent/pre-step")).toBeUndefined();
  });

  it("enables through sol-pi.json and handles missing compaction service gracefully", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(home, "sol-pi.json"), JSON.stringify({ version: 1, onlineContextCompact: true }));
    const ctx = new FakeContext();
    apply(ctx as any, {});
    expect(ctx.tools.registered.map((tool) => tool.name)).toEqual(["update_plan"]);
    expect(ctx.listeners.get("agent/pre-step")).toHaveLength(1);
  });
});
