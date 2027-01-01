import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  apply,
  normalizeWindowsShellPath,
  resolveToolPath,
  THEN_RUN_FAILED,
  THEN_RUN_SKIPPED,
  THEN_RUN_SUCCEEDED,
} from "../src/action-fusion/index.js";
import { withFusedFileQueue } from "../src/action-fusion/file-queue.js";
import {
  FakeContext,
  FakeFs,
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

beforeEach(async () => {
  const home = await tempDir("sol-pi-home-");
  dirs.push(home);
  restoreHome = withDshHome(home);
});

afterEach(async () => {
  restoreHome();
  await cleanupDirs(dirs);
});

async function setup(options: { thenRunDefaultTimeoutSeconds?: number; shellHandler?: (spec: any) => any } = {}) {
  const cwd = await tempDir("sol-pi-af-");
  dirs.push(cwd);
  const fs = new FakeFs();
  const shell = new FakeShell();
  if (options.shellHandler) shell.handler = options.shellHandler;
  const ctx = new FakeContext();
  ctx.provide("fs", fs);
  ctx.provide("shell", shell);
  ctx.provide("workingDirectory", new FakeWorkingDirectory(cwd));
  const session = new FakeSession("af-session", cwd);
  const agent = fakeAgent(session);
  agent.ctx = Object.create(ctx);
  const agents = { list: () => [agent] };
  ctx.provide("agents", agents);
  apply(ctx as any, options.thenRunDefaultTimeoutSeconds === undefined ? {} : { thenRunDefaultTimeoutSeconds: options.thenRunDefaultTimeoutSeconds });
  const tool = (name: string) => ctx.tools.registered.find((candidate) => candidate.name === name)!;
  return { ctx, fs, shell, cwd, agent, session, tool, agents };
}

describe("Action Fusion", () => {
  it("advertises then_run on edit and write", async () => {
    const mounted = await setup();
    for (const name of ["write", "edit"]) {
      const properties = (mounted.tool(name).parameters as any).properties;
      expect(properties.then_run).toMatchObject({
        type: "object",
        properties: {
          command: { type: "string" },
          timeout: { type: "number" },
        },
        required: ["command"],
      });
      expect(properties.then_run.description).toContain(`after the ${name} succeeds`);
    }
  });

  it("keeps built-in dsh parameters and output contracts", async () => {
    const { tool } = await setup();
    expect(Object.keys((tool("write").parameters as any).properties)).toEqual(["file_path", "content", "then_run"]);
    expect(Object.keys((tool("edit").parameters as any).properties)).toEqual([
      "file_path",
      "old_string",
      "new_string",
      "replace_all",
      "then_run",
    ]);
    expect(tool("write").guidance?.text).toContain("prefer edit");
  });

  it("registers on agents created after the plugin loads", async () => {
    const cwd = await tempDir("sol-pi-af-late-");
    dirs.push(cwd);
    const ctx = new FakeContext();
    ctx.provide("fs", new FakeFs());
    ctx.provide("shell", new FakeShell());
    ctx.provide("workingDirectory", new FakeWorkingDirectory(cwd));
    const agents: any = { list: () => [] };
    ctx.provide("agents", agents);
    apply(ctx as any, {});
    expect(ctx.tools.registered).toEqual([]);
    const agent = fakeAgent(new FakeSession("late", cwd));
    agent.ctx = Object.create(ctx);
    agents.list = () => [agent];
    for (const listener of ctx.listeners.get("agent/created") ?? []) listener({ agent });
    expect(ctx.tools.registered.map((tool) => tool.name)).toEqual(["write", "edit"]);
    for (const listener of ctx.listeners.get("agent/created") ?? []) listener({ agent });
    expect(ctx.tools.registered.map((tool) => tool.name)).toEqual(["write", "edit"]);
  });

  it("runs write then_run via ctx.shell with timeout seconds converted to milliseconds", async () => {
    const { ctx, fs, shell, cwd, agent } = await setup({
      shellHandler: async (spec) => {
        expect(spec.workdir).toBe(cwd);
        expect(spec.timeoutMs).toBe(12_000);
        expect(await readFile(join(cwd, "target.txt"), "utf8")).toBe("new content\n");
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stdout: { text: "write check passed\n" }, stderr: { text: "" } };
      },
    });
    const { result, value } = await runTool(ctx, "write", {
      file_path: "target.txt",
      content: "new content\n",
      then_run: { command: "check write", timeout: 12 },
    }, { agent });
    expect(shell.commands).toEqual(["check write"]);
    expect(result.isError).toBe(false);
    expect(textOf(result.content)).toContain("<path>" + join(cwd, "target.txt") + "</path>");
    expect(textOf(result.content)).toContain("Created file");
    expect(textOf(result.content)).toContain(`${THEN_RUN_SUCCEEDED}\nwrite check passed`);
    expect(value).toMatchObject({ path: join(cwd, "target.txt"), operation: "create", before: null, after: "new content\n" });
    expect(fs.writes).toHaveLength(1);
    expect(ctx.emitted.some((entry) => entry.name === "fs/observed")).toBe(true);
    expect(ctx.emitted.some((entry) => entry.name === "fs/write-intent")).toBe(false);
  });

  it("applies the configured then_run default timeout when the model omits one", async () => {
    const { ctx, shell, agent } = await setup({
      thenRunDefaultTimeoutSeconds: 7,
      shellHandler: async (spec) => {
        expect(spec.timeoutMs).toBe(7_000);
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stdout: { text: "ok\n" }, stderr: { text: "" } };
      },
    });
    const { result } = await runTool(ctx, "write", {
      file_path: "default-timeout.txt",
      content: "x",
      then_run: { command: "check default" },
    }, { agent });
    expect(result.isError).toBe(false);
    expect(shell.commands).toEqual(["check default"]);
  });

  it("runs edit then_run after the edited content is visible", async () => {
    const { ctx, cwd, shell, agent } = await setup({
      shellHandler: async () => {
        expect(await readFile(join(cwd, "edited.txt"), "utf8")).toBe("after\n");
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stdout: { text: "edit check passed\n" }, stderr: { text: "" } };
      },
    });
    await writeFile(join(cwd, "edited.txt"), "before\n");
    const { result, value } = await runTool(ctx, "edit", {
      file_path: "edited.txt",
      old_string: "before",
      new_string: "after",
      then_run: { command: "check edit" },
    }, { agent });
    expect(shell.commands).toEqual(["check edit"]);
    expect(textOf(result.content)).toContain(THEN_RUN_SUCCEEDED);
    expect(textOf(result.content)).toContain("edit check passed");
    expect(value).toMatchObject({ path: join(cwd, "edited.txt"), before: "before\n", after: "after\n" });
  });

  it("leaves mutation without then_run untouched and does not call shell", async () => {
    const { ctx, cwd, shell, agent } = await setup();
    const { result } = await runTool(ctx, "write", { file_path: "plain.txt", content: "plain\n" }, { agent });
    expect(shell.commands).toEqual([]);
    expect(textOf(result.content)).not.toContain("[then_run:");
    expect(await readFile(join(cwd, "plain.txt"), "utf8")).toBe("plain\n");
  });

  it("preserves a successful mutation when then_run fails", async () => {
    const { ctx, cwd, agent } = await setup({
      shellHandler: async () => ({
        exitCode: 7,
        signal: null,
        timedOut: false,
        aborted: false,
        stdout: { text: "" },
        stderr: { text: "validation failed\n" },
      }),
    });
    const { result } = await runTool(ctx, "write", {
      file_path: "preserved.txt",
      content: "keep me\n",
      then_run: { command: "exit 7" },
    }, { agent });
    expect(result.isError).toBe(true);
    const text = textOf(result.content);
    expect(text).toContain("Created file");
    expect(text).toContain(`${THEN_RUN_FAILED}\n[stderr]\nvalidation failed\n[exit code: 7]`);
    expect(text).not.toContain(THEN_RUN_SUCCEEDED);
    expect(await readFile(join(cwd, "preserved.txt"), "utf8")).toBe("keep me\n");
  });

  it("skips then_run and reports it when the mutation fails", async () => {
    const { ctx, fs, shell, agent } = await setup();
    fs.writeError = new Error("disk full");
    const { result } = await runTool(ctx, "write", {
      file_path: "never.txt",
      content: "x\n",
      then_run: { command: "must not run" },
    }, { agent });
    expect(result.isError).toBe(true);
    expect(textOf(result.content)).toContain("disk full");
    expect(textOf(result.content)).toContain(THEN_RUN_SKIPPED);
    expect(textOf(result.content)).toContain("The file mutation did not complete successfully");
    expect(shell.commands).toEqual([]);
  });

  it("skips then_run when the mutation body rejects invalid arguments", async () => {
    const { ctx, shell, agent } = await setup();
    const { result } = await runTool(ctx, "write", {
      file_path: "   ",
      content: "x",
      then_run: { command: "must not run" },
    }, { agent });
    expect(result.isError).toBe(true);
    expect(textOf(result.content)).toContain("file_path must be a non-empty string");
    expect(textOf(result.content)).toContain(THEN_RUN_SKIPPED);
    expect(shell.commands).toEqual([]);
  });

  it("keeps the file queue locked through then_run", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const { ctx, fs, cwd, agent } = await setup({
      shellHandler: async () => {
        started();
        await blocked;
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stdout: { text: "" }, stderr: { text: "" } };
      },
    });
    const first = runTool(ctx, "write", {
      file_path: "ordered.txt",
      content: "first",
      then_run: { command: "block" },
    }, { agent, callId: "write-1" });
    await startedPromise;
    const second = runTool(ctx, "write", { file_path: "ordered.txt", content: "second" }, { agent, callId: "write-2" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fs.writes).toHaveLength(1);
    release();
    await Promise.all([first, second]);
    expect(fs.writes).toHaveLength(2);
    expect(await readFile(join(cwd, "ordered.txt"), "utf8")).toBe("second");
  });

  it("serializes direct uses of the file queue", async () => {
    const events: string[] = [];
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    let releaseFirst!: () => void;
    const release = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const queuePath = join(tmpdir(), `action-fusion-queue-${Date.now()}`);
    const first = withFusedFileQueue(queuePath, async () => {
      events.push("first:start");
      firstStarted();
      await release;
      events.push("first:end");
    });
    await started;
    const second = withFusedFileQueue(queuePath, async () => {
      events.push("second");
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(["first:start"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second"]);
  });

  it("resolves file URLs, @ prefixes, and Unicode spaces", () => {
    const cwd = join(tmpdir(), "action-fusion-cwd");
    const target = join(tmpdir(), "space and #hash %.txt");
    const url = pathToFileURL(target).href;
    expect(resolveToolPath(cwd, url)).toBe(target);
    expect(resolveToolPath(cwd, `@${url}`)).toBe(target);
    expect(resolveToolPath(cwd, "target\u00A0file.txt")).toBe(join(cwd, "target file.txt"));
    expect(resolveToolPath(cwd, "@target.txt")).toBe(join(cwd, "target.txt"));
  });

  it("normalizes Windows shell drive paths only on win32", () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    if (!original) throw new Error("process.platform is not configurable");
    try {
      Object.defineProperty(process, "platform", { ...original, value: "win32" });
      expect(normalizeWindowsShellPath("/c/src/app.ts")).toBe("C:\\src\\app.ts");
      expect(normalizeWindowsShellPath("/mnt/d/work/notes.md")).toBe("D:\\work\\notes.md");
      expect(normalizeWindowsShellPath("/usr/local/bin/pi")).toBe("/usr/local/bin/pi");
      Object.defineProperty(process, "platform", { ...original, value: "linux" });
      expect(normalizeWindowsShellPath("/c/src/app.ts")).toBe("/c/src/app.ts");
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  });

  it("skips the command when the target changes after mutation", async () => {
    const dir = await tempDir("sol-pi-changed-");
    dirs.push(dir);
    const filePath = join(dir, "changed.txt");
    await writeFile(filePath, "mutation result\n");
    const { assertUnchangedBeforeCommand } = await import("../src/action-fusion/then-run.js");
    await expect(assertUnchangedBeforeCommand(filePath, async () => {
      await writeFile(filePath, "external change\n");
    })).rejects.toThrow(THEN_RUN_SKIPPED);
  });
});
