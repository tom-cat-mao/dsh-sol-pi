import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as pluginModule from "../src/v2-bash-yield/index.js";
import {
  apply,
  backgroundJobs,
  CACHE_TTL_MS,
  CLAUDE_CODE_BASH_TIMEOUT_MS,
  clip,
  Config,
  GPU_CLAUDE_BASH_TIMEOUT_MS,
  inject,
  name,
  yieldMsFor,
  yieldNote,
  yieldText,
  type JobContext,
  type JobEntry,
} from "../src/v2-bash-yield/index.js";
import {
  FakeContext,
  FakeSession,
  FakeShell,
  FakeWorkingDirectory,
  cleanupDirs,
  fakeAgent,
  runTool,
  tempDir,
  textOf,
  withDshHome,
} from "./helpers.js";

const dirs: string[] = [];
let restoreHome: () => void;

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
  const home = await tempDir("sol-pi-v2-by-home-");
  dirs.push(home);
  restoreHome = withDshHome(home);
});

afterEach(async () => {
  restoreHome();
  await cleanupDirs(dirs);
});

async function setupPlugin(options: {
  yieldMs?: number;
  gpu?: boolean;
  maxJobs?: number;
  sandboxMode?: string;
  model?: { provider: string; model: string };
  shellHandler?: (spec: any) => any;
  withJobs?: boolean;
  jobsUnavailable?: boolean;
} = {}) {
  const cwd = await tempDir("sol-pi-v2-by-");
  dirs.push(cwd);
  const shell = new FakeShell();
  if (options.sandboxMode !== undefined) {
    (shell as any).sandboxMode = options.sandboxMode;
  }
  if (options.shellHandler) shell.handler = options.shellHandler;

  const ctx = new FakeContext();
  ctx.provide("shell", shell);
  ctx.provide("workingDirectory", new FakeWorkingDirectory(cwd));

  const startedJobs = new Map<string, any>();
  const removedJobs: string[] = [];
  const killedJobs: Array<{ id: string; reason: string }> = [];
  if (options.withJobs) {
    let seq = 0;
    ctx.provide("jobs", {
      start(spec: any) {
        if (options.jobsUnavailable) {
          throw Object.assign(new Error("no job controller serves this agent"), { code: "JOB_CONTROLLER_UNAVAILABLE" });
        }
        const id = `bash-${++seq}`;
        const runHandle = spec.run();
        startedJobs.set(id, { spec, runHandle });
        return id;
      },
      kill(id: string, _owner: unknown, reason: string) {
        killedJobs.push({ id, reason });
        startedJobs.get(id)?.runHandle?.cancel?.(reason);
      },
      remove(id: string) {
        removedJobs.push(id);
        startedJobs.delete(id);
      },
    });
  }

  const session = new FakeSession("v2-by-session", cwd);
  const agent = fakeAgent(session);
  if (options.model) {
    agent.model = { current: () => options.model };
  }
  agent.ctx = Object.create(ctx);
  const agents = { list: () => [agent] };
  ctx.provide("agents", agents);

  const disposers: Array<() => unknown> = [];
  const origEffect = ctx.effect.bind(ctx);
  ctx.effect = (fn: () => unknown) => {
    const d = origEffect(fn);
    disposers.push(d);
    return d;
  };

  apply(ctx as any, {
    ...(options.yieldMs !== undefined ? { yieldMs: options.yieldMs } : {}),
    ...(options.gpu !== undefined ? { gpu: options.gpu } : {}),
    ...(options.maxJobs !== undefined ? { maxJobs: options.maxJobs } : {}),
  });

  // Also register a secondary read-like tool so we can test notice delivery on a later tool result.
  ctx.tools.register({
    name: "echo_tool",
    description: "Echo text",
    parameters: { text: { type: "string", required: true } },
    output: {
      schema: { type: "object", properties: { text: { type: "string", required: true } } },
      render: (_args: unknown, value: unknown) => [{ type: "text", text: (value as { text: string }).text }],
    },
    async execute(args: any) {
      return { text: String(args.text) };
    },
  } as any);

  const tool = (toolName: string) => ctx.tools.registered.find((t) => t.name === toolName);

  return {
    ctx,
    shell,
    cwd,
    agent,
    session,
    tool,
    startedJobs,
    removedJobs,
    killedJobs,
    disposePlugin: () => {
      for (const d of disposers) d();
    },
  };
}

describe("v2-bash-yield plugin", () => {
  it("exports Cordis plugin metadata without default export", () => {
    expect(name).toBe("sol-pi-v2-bash-yield");
    expect(inject).toEqual(["tools", "shell", "workingDirectory"]);
    expect(Config).toBeDefined();
    expect(typeof apply).toBe("function");
    expect((pluginModule as Record<string, unknown>).default).toBeUndefined();
  });

  it("mounts unconditionally and ignores legacy SoL-Pi JSON enablement flags", async () => {
    const home = process.env.DSH_HOME!;
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(join(home, "agent"), { recursive: true });
    writeFileSync(join(home, "agent", "sol-pi.json"), JSON.stringify({ version: 1, v2BashYield: false }));
    const ctx = new FakeContext();
    ctx.provide("shell", new FakeShell());
    ctx.provide("workingDirectory", new FakeWorkingDirectory(process.cwd()));
    const agent = fakeAgent(new FakeSession("mounted", process.cwd()));
    agent.ctx = Object.create(ctx);
    ctx.provide("agents", { list: () => [agent] });

    apply(ctx as any, {});

    expect(ctx.tools.registered.map((tool) => tool.name)).toEqual(["bash"]);
    expect(ctx.listeners.get("tools/post-execute")?.length ?? 0).toBeGreaterThan(0);
  });

  it("registers per live and late-created agents without duplicates", async () => {
    const cwd = await tempDir("sol-pi-v2-by-late-");
    dirs.push(cwd);
    const ctx = new FakeContext();
    ctx.provide("shell", new FakeShell());
    ctx.provide("workingDirectory", new FakeWorkingDirectory(cwd));
    const agents: any = { list: () => [] };
    ctx.provide("agents", agents);

    apply(ctx as any, {});
    expect(ctx.tools.registered).toEqual([]);

    const agent = fakeAgent(new FakeSession("late-1", cwd));
    agent.ctx = Object.create(ctx);
    agents.list = () => [agent];

    for (const listener of ctx.listeners.get("agent/created") ?? []) {
      await listener({ agent });
    }
    expect(ctx.tools.registered.map((t) => t.name)).toEqual(["bash"]);

    // Firing agent/created again for the same agent must not duplicate registration.
    for (const listener of ctx.listeners.get("agent/created") ?? []) {
      await listener({ agent });
    }
    expect(ctx.tools.registered.map((t) => t.name)).toEqual(["bash"]);
  });

  it("advertises dsh-compatible bash schema and yield note", async () => {
    const plain = await setupPlugin();
    const bash = plain.tool("bash")!;
    expect(bash.description).toContain(yieldNote(false));
    const props = (bash.parameters as any).properties;
    expect(Object.keys(props)).toEqual(["description", "command", "timeoutMs", "workdir", "run_in_background"]);

    const sandboxed = await setupPlugin({ sandboxMode: "workspace-write" });
    const sandboxProps = (sandboxed.tool("bash")!.parameters as any).properties;
    expect(Object.keys(sandboxProps)).toEqual([
      "description",
      "command",
      "timeoutMs",
      "workdir",
      "run_in_background",
      "sandbox_permissions",
      "justification",
    ]);
  });

  it("computes v2 timeout constants for Claude, GPU Claude, and other models", () => {
    expect(CLAUDE_CODE_BASH_TIMEOUT_MS).toBe(120_000);
    expect(GPU_CLAUDE_BASH_TIMEOUT_MS).toBe(600_000);
    expect(CACHE_TTL_MS).toBe(300_000);

    expect(yieldMsFor({ api: "anthropic-messages" }, false)).toBe(120_000);
    expect(yieldMsFor({ api: "anthropic-messages" }, true)).toBe(600_000);
    expect(yieldMsFor({ provider: "anthropic", model: "claude-sonnet-4" }, false)).toBe(120_000);
    expect(yieldMsFor({ provider: "anthropic", model: "claude-opus-4" }, true)).toBe(600_000);
    expect(yieldMsFor({ provider: "openai", model: "gpt-5" }, false)).toBe(300_000);
  });

  it("returns normal foreground result when command completes under wait", async () => {
    const { ctx, agent, cwd } = await setupPlugin({
      yieldMs: 500,
      shellHandler: async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        timeoutMs: 500,
        stdout: { text: "hello world\n" },
        stderr: { text: "" },
      }),
    });

    const { value, result } = await runTool(
      ctx,
      "bash",
      { description: "Print hello", command: "echo hello world" },
      { agent, callId: "c-fast" },
    );
    expect(result.isError).toBe(false);
    expect(value).toMatchObject({
      kind: "foreground",
      cwd,
      exitCode: 0,
      stdout: { text: "hello world\n", truncated: false },
    });
    expect(textOf(result.content)).toBe("hello world\n");
  });

  it("reports non-zero exit code in foreground result", async () => {
    const { ctx, agent } = await setupPlugin({
      yieldMs: 500,
      shellHandler: async () => ({
        exitCode: 2,
        signal: null,
        timedOut: false,
        aborted: false,
        timeoutMs: 500,
        stdout: { text: "partial\n" },
        stderr: { text: "boom\n" },
      }),
    });

    const { value, result } = await runTool(
      ctx,
      "bash",
      { description: "Run failing command", command: "exit 2" },
      { agent, callId: "c-fail" },
    );
    expect(value.kind).toBe("foreground");
    expect(value.exitCode).toBe(2);
    expect(textOf(result.content)).toContain("[stderr]\nboom\n");
    expect(textOf(result.content)).toContain("[exit code: 2]");
  });

  it("yields long command with notice and delivers completion notice once on later tool result without host job registration", async () => {
    let resolveCmd!: (val: any) => void;
    const { ctx, agent, cwd, startedJobs } = await setupPlugin({
      yieldMs: 15,
      withJobs: true,
      shellHandler: () =>
        new Promise((resolve) => {
          resolveCmd = resolve;
        }),
    });

    const { value, result } = await runTool(
      ctx,
      "bash",
      { description: "Run long build", command: "sleep 10" },
      { agent, callId: "c-long" },
    );
    expect(value.kind).toBe("promoted");
    expect(value.cwd).toBe(cwd);
    expect(value.jobId).toBe("1");
    expect(textOf(result.content)).toContain("goes on in the background as job 1");
    expect(startedJobs.size).toBe(0);

    // Finish the background command with non-zero exit.
    resolveCmd({
      exitCode: 3,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 15,
      stdout: { text: "step 1\nstep 2\n" },
      stderr: { text: "err line\n" },
    });
    await tick();

    // Nested (parent) tool call must NOT receive the notice.
    const nested = await runTool(
      ctx,
      "echo_tool",
      { text: "nested" },
      { agent, callId: "c-nested", parent: { token: Symbol("p"), host: undefined } },
    );
    expect(textOf(nested.result.content)).toBe("nested");

    // Next non-nested tool call receives the notice once.
    const next1 = await runTool(
      ctx,
      "echo_tool",
      { text: "ok-1" },
      { agent, callId: "c-next-1" },
    );
    const next1Text = textOf(next1.result.content);
    expect(next1Text).toContain("ok-1");
    expect(next1Text).toContain("[Background job 1 ended after");
    expect(next1Text).toContain("failed; exit 3");
    expect(next1Text).toContain("sleep 10");
    expect(next1Text).toContain("step 1\nstep 2");

    // Subsequent tool call must NOT receive the same notice again.
    const next2 = await runTool(
      ctx,
      "echo_tool",
      { text: "ok-2" },
      { agent, callId: "c-next-2" },
    );
    expect(textOf(next2.result.content)).toBe("ok-2");
  });

  it("handles abort during foreground wait without leaking background jobs", async () => {
    const abortController = new AbortController();
    let seenSpecSignal: AbortSignal | undefined;
    const { ctx, agent, killedJobs, removedJobs } = await setupPlugin({
      yieldMs: 5000,
      withJobs: true,
      shellHandler: (spec) => {
        seenSpecSignal = spec.signal;
        return new Promise(() => {
          // Never resolves unless aborted externally.
        });
      },
    });

    const pending = runTool(
      ctx,
      "bash",
      { description: "Wait forever", command: "sleep 999" },
      { agent, callId: "c-abort", signal: abortController.signal },
    );
    await tick();
    abortController.abort();
    const { result } = await pending;

    expect(result.isError).toBe(true);
    expect(result.error?.message).toContain("aborted");
    expect(seenSpecSignal?.aborted).toBe(true);
    expect(killedJobs.length).toBe(0);
    expect(removedJobs.length).toBe(0);

    // No completion notice should appear on later tool calls.
    const after = await runTool(ctx, "echo_tool", { text: "clean" }, { agent, callId: "c-after" });
    expect(textOf(after.result.content)).toBe("clean");
  });

  it("supports run_in_background both with and without ctx.jobs without using the host registry", async () => {
    const withJobs = await setupPlugin({
      withJobs: true,
      jobsUnavailable: true,
      shellHandler: (spec) =>
        spec.command === "node server.js"
          ? new Promise(() => {})
          : {
              exitCode: 0,
              signal: null,
              timedOut: false,
              aborted: false,
              timeoutMs: 500,
              stdout: { text: "fg\n" },
              stderr: { text: "" },
            },
    });
    const res1 = await runTool(
      withJobs.ctx,
      "bash",
      { description: "Start server", command: "node server.js", run_in_background: true },
      { agent: withJobs.agent, callId: "c-bg-1" },
    );
    expect(res1.value).toMatchObject({ kind: "background", jobId: "1", cwd: withJobs.cwd });
    expect(textOf(res1.result.content)).toBe("started background job 1");
    expect(withJobs.startedJobs.size).toBe(0);

    const fg = await runTool(
      withJobs.ctx,
      "bash",
      { description: "Foreground command", command: "echo fg" },
      { agent: withJobs.agent, callId: "c-fg-host-jobs" },
    );
    expect(fg.value.kind).toBe("foreground");
    expect(withJobs.startedJobs.size).toBe(0);

    let resolveBg!: (val: any) => void;
    const withoutJobs = await setupPlugin({
      withJobs: false,
      shellHandler: () => new Promise((r) => { resolveBg = r; }),
    });
    const res2 = await runTool(
      withoutJobs.ctx,
      "bash",
      { description: "Start job", command: "echo bg-done", run_in_background: true },
      { agent: withoutJobs.agent, callId: "c-bg-2" },
    );
    expect(res2.value).toMatchObject({ kind: "background", jobId: "1", cwd: withoutJobs.cwd });
    resolveBg({
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 0,
      stdout: { text: "bg-done\n" },
      stderr: { text: "" },
    });
    await tick();

    const follow = await runTool(
      withoutJobs.ctx,
      "echo_tool",
      { text: "check" },
      { agent: withoutJobs.agent, callId: "c-bg-follow" },
    );
    expect(textOf(follow.result.content)).toContain("[Background job 1 ended");
    expect(textOf(follow.result.content)).toContain("bg-done");
  });

  it("assigns completion stints from the current model descriptor and releases batch reservations on session step/end", async () => {
    let resolveCmd!: (val: any) => void;
    const { ctx, agent, session, startedJobs } = await setupPlugin({
      yieldMs: 15,
      withJobs: true,
      model: { provider: "anthropic", model: "claude-haiku-4-5" },
      shellHandler: () => new Promise((resolve) => { resolveCmd = resolve; }),
    });
    const otherSession = new FakeSession("other-session", process.cwd());
    const otherAgent = fakeAgent(otherSession);
    otherAgent.ctx = Object.create(ctx);
    for (const listener of ctx.listeners.get("agent/created") ?? []) await listener({ agent: otherAgent });

    const service = (ctx.get("solPiV2BashYield") ?? (ctx as any).solPiV2BashYield) as any;
    const controller = service.jobsFor(agent);
    const otherController = service.jobsFor(otherAgent);
    const endBatchSpy = vi.spyOn(controller, "endBatch");
    const otherEndBatchSpy = vi.spyOn(otherController, "endBatch");

    const spanEvent = session.append("sol-pi/v2-bash-yield" as any, {
      kind: "applied",
      mechanism: "momentum-switch",
      reason: "handoff",
      strong: { provider: "openai", id: "gpt-6.1-sol" },
      cheap: { provider: "anthropic", id: "claude-haiku-4-5" },
    });

    await runTool(ctx, "bash", { description: "Slow", command: "sleep 5" }, { agent, callId: "stint-bash" });
    resolveCmd({
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 15,
      stdout: { text: "done\n" },
      stderr: { text: "" },
    });
    await tick();

    const first = await runTool(ctx, "echo_tool", { text: "first" }, { agent, callId: "stint-carrier-1" });
    expect(textOf(first.result.content)).toContain("[Background job 1 ended");
    const endRecords = session.events.filter((e: any) => e.data?.mechanism === "bash-yield-end");
    expect(endRecords).toHaveLength(1);
    expect(endRecords[0].data.stint).toBe(String(spanEvent.seq));

    // Carrier was not persisted to the session; same-batch calls are coalesced.
    const sameBatch = await runTool(ctx, "echo_tool", { text: "second" }, { agent, callId: "stint-carrier-2" });
    expect(textOf(sameBatch.result.content)).toBe("second");

    const emitSessionEvent = (s: FakeSession, type: string) => {
      const event = { type, seq: 999, time: Date.now(), data: {} } as any;
      for (const listener of ctx.listeners.get("session/event") ?? []) listener(s, event);
    };
    emitSessionEvent(otherSession, "step/end");
    expect(otherEndBatchSpy).toHaveBeenCalledTimes(1);
    expect(endBatchSpy).not.toHaveBeenCalled();

    emitSessionEvent(session, "turn/end");
    expect(endBatchSpy).not.toHaveBeenCalled();

    emitSessionEvent(session, "step/end");
    expect(endBatchSpy).toHaveBeenCalledTimes(1);
    const retried = await runTool(ctx, "echo_tool", { text: "third" }, { agent, callId: "stint-carrier-3" });
    expect(textOf(retried.result.content)).toContain("[Background job 1 ended");

    for (const listener of ctx.listeners.get("agent/disposed") ?? []) listener({ agent });
    emitSessionEvent(session, "step/end");
    expect(endBatchSpy).toHaveBeenCalledTimes(1);
    expect(startedJobs.size).toBe(0);
  });

  it("cleans up active jobs on agent/disposed", async () => {
    let seenSignal: AbortSignal | undefined;
    const { ctx, agent } = await setupPlugin({
      yieldMs: 10,
      shellHandler: (spec) => {
        seenSignal = spec.signal;
        return new Promise(() => {});
      },
    });

    const { value } = await runTool(
      ctx,
      "bash",
      { description: "Run daemon", command: "sleep 100" },
      { agent, callId: "c-disp" },
    );
    expect(value.kind).toBe("promoted");
    expect(seenSignal?.aborted).toBe(false);

    for (const listener of ctx.listeners.get("agent/disposed") ?? []) {
      listener({ agent });
    }
    expect(seenSignal?.aborted).toBe(true);
  });
});

describe("pure backgroundJobs registry", () => {
  it("clips long output preserving head and tail", () => {
    const short = "abc";
    expect(clip(short)).toBe("abc");
    const long = "HEAD_" + "x".repeat(6000) + "_TAIL";
    const clipped = clip(long);
    expect(clipped.startsWith("HEAD_")).toBe(true);
    expect(clipped.endsWith("_TAIL")).toBe(true);
    expect(clipped).toContain("chars omitted");
    expect(clipped.length).toBeLessThan(4100);
  });

  it("delivers only once when carrier is persisted, and retries if unpersisted after endBatch", async () => {
    const entries: JobEntry[] = [];
    let seq = 0;
    const log = (data: Record<string, unknown>) => {
      entries.push({ id: `e-${++seq}`, type: "custom", customType: "sol-pi-v2", data });
      return true;
    };
    const ctx: JobContext = { sessionManager: { getBranch: () => entries } };
    const jobs = backgroundJobs({
      log,
      waitFor: () => 1,
      yieldText,
    });

    let finish!: (res: any) => void;
    await jobs.execute(
      { execute: () => new Promise((r) => { finish = r; }) },
      "call-1",
      { command: "make build" },
      undefined,
      ctx,
    );
    finish({ structuredContent: { output: "build ok", exit_code: 0 } });
    await tick();

    const firstOffer = jobs.notices({ toolCallId: "lost-call", content: [{ type: "text", text: "hi" }] }, ctx);
    expect(firstOffer?.content[1]?.text).toContain("[Background job 1 ended");

    // Same batch: coalesced, returns undefined.
    expect(jobs.notices({ toolCallId: "same-batch", content: [] }, ctx)).toBeUndefined();

    // End batch without persisting carrier: retries on next tool result.
    jobs.endBatch();
    const retryOffer = jobs.notices({ toolCallId: "retry-call", content: [] }, ctx);
    expect(retryOffer).toBeDefined();

    // Persist carrier in session entries: subsequent notices return undefined.
    entries.push({
      id: `e-${++seq}`,
      message: { role: "toolResult", toolCallId: "retry-call", content: retryOffer!.content },
    });
    jobs.endBatch();
    expect(jobs.notices({ toolCallId: "after-persist", content: [] }, ctx)).toBeUndefined();
  });

  it("degrades gracefully on restart when running job result was not captured", () => {
    const entries: JobEntry[] = [
      {
        id: "launch-1",
        type: "custom",
        customType: "sol-pi-v2",
        data: { kind: "applied", mechanism: "bash-yield", job: 1, command: "long-task" },
      },
    ];
    const log = (data: Record<string, unknown>) => {
      entries.push({ id: `e-${entries.length + 1}`, type: "custom", customType: "sol-pi-v2", data });
      return true;
    };
    const ctx: JobContext = { sessionManager: { getBranch: () => entries } };
    const jobs = backgroundJobs({
      log,
      waitFor: () => 100,
      yieldText,
    });

    const notice = jobs.notices({ toolCallId: "first-after-restart", content: [] }, ctx);
    expect(notice?.content[0]?.text).toContain("[Background job 1 result not captured: long-task]");
    expect(notice?.content[0]?.text).toContain("The previous process ended before this result was captured");
  });

  it("enforces maxJobs limit, supports list/stop, and warns when log fails", async () => {
    const entries: JobEntry[] = [];
    const warnings: string[] = [];
    let allowLog = true;
    const log = (data: Record<string, unknown>) => {
      if (!allowLog) return false;
      entries.push({ id: `e-${entries.length + 1}`, type: "custom", customType: "sol-pi-v2", data });
      return true;
    };
    const ctx: JobContext = { sessionManager: { getBranch: () => entries } };
    const jobs = backgroundJobs({
      log,
      waitFor: () => 5,
      yieldText,
      maxJobs: 1,
      warn: (_c, code) => warnings.push(code),
    });

    let abortedFirst = false;
    let resolveFirst!: (val: any) => void;
    await jobs.execute(
      { execute: () => new Promise((resolve) => { resolveFirst = resolve; }) },
      "j1",
      { command: "cmd-1" },
      undefined,
      ctx,
      {
        onAbort: () => {
          abortedFirst = true;
          resolveFirst({ content: [{ type: "text", text: "killed" }], isError: true });
        },
      },
    );
    expect(jobs.list()).toHaveLength(1);
    expect(jobs.list()[0]?.status).toBe("running");

    // Second job hits maxJobs=1 limit and falls back to waiting for ordinary result.
    const second = await jobs.execute(
      {
        execute: () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ content: [{ type: "text", text: "done-2" }] }), 15),
          ),
      },
      "j2",
      { command: "cmd-2" },
      undefined,
      ctx,
    );
    expect(warnings).toContain("bash-yield-limit");
    expect(second.content?.[0]?.text).toBe("done-2");

    expect(jobs.stop(1)).toBe(true);
    expect(abortedFirst).toBe(true);
    await tick();

    // Log failure degradation.
    allowLog = false;
    const fallback = await jobs.execute(
      {
        execute: () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ content: [{ type: "text", text: "untracked-ok" }] }), 15),
          ),
      },
      "j3",
      { command: "cmd-3" },
      undefined,
      ctx,
    );
    expect(warnings).toContain("bash-yield-untracked");
    expect(fallback.content?.[0]?.text).toBe("untracked-ok");
  });

  it("works with fake clock timers without real waiting", async () => {
    vi.useFakeTimers();
    try {
      const entries: JobEntry[] = [];
      const jobs = backgroundJobs({
        log: (data) => {
          entries.push({ id: `e-${entries.length + 1}`, type: "custom", customType: "sol-pi-v2", data });
          return true;
        },
        now: () => Date.now(),
        clock: {
          setTimeout: (fn, ms) => setTimeout(fn, ms),
          clearTimeout: (id) => clearTimeout(id),
        },
        waitFor: () => 120_000,
        yieldText,
      });

      const ctx: JobContext = { sessionManager: { getBranch: () => entries } };
      const pending = jobs.execute(
        { execute: () => new Promise(() => {}) },
        "fake-clk",
        { command: "slow-job" },
        undefined,
        ctx,
      );
      await vi.advanceTimersByTimeAsync(120_000);
      const res = await pending;
      expect(res.details?.job).toBe(1);
      expect(res.content?.[0]?.text).toContain("after 2 minutes");
      jobs.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
