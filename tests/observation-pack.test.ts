import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  apply,
  FULL_SENDS,
  observationPackProjection,
  packSession,
  THRESHOLD_BYTES,
} from "../src/observation-pack/index.js";
import {
  countLines,
  createObservation,
  ensureStored,
  observationPath,
  placeholderFor,
  readRecallChunk,
} from "../src/observation-pack/observation.js";
import { runtimeRoot } from "../src/runtime-paths.js";
import {
  FakeContext,
  FakeSession,
  cleanupDirs,
  fakeAgent,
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
  home = await tempDir("sol-pi-obs-home-");
  dirs.push(home);
  restoreHome = withDshHome(home);
});

afterEach(async () => {
  restoreHome();
  await cleanupDirs(dirs);
});

function repeatPastThreshold(line: string): string {
  return line.repeat(Math.ceil((THRESHOLD_BYTES + 1) / Buffer.byteLength(line, "utf8")));
}

function buildSession(projections: readonly any[] = []): FakeSession {
  const cwd = join(home, "work");
  const session = new FakeSession("obs-session", cwd, projections);
  return session;
}

function addToolResult(session: FakeSession, body: string, toolCallId = "call-1"): number {
  session.append("tool/call", { turn: 1, step: 1, callId: toolCallId, name: "bash", arguments: "{}" });
  const event = session.appendToolResult(body, toolCallId, `tool-msg-${toolCallId}`);
  return event.seq;
}

describe("Observation Pack", () => {
  it("archives large pure-text results, sends them full twice, then appends one durable projection", async () => {
    const ctx = new FakeContext();
    apply(ctx as any, {});
    const session = buildSession(ctx.sessions.projections);
    session.appendMessage("user", [{ type: "text", text: "go" }], "user-1");
    session.appendMessage("assistant", [{ type: "text", text: "calling bash" }], "assistant-1");
    const body = `head line\n${repeatPastThreshold("middle line\n")}tail line\n`;
    const resultSeq = addToolResult(session, body);

    const first = await packSession(session as any, { dshHome: home });
    expect(first).toEqual([]);
    session.appendMessage("assistant", [{ type: "text", text: "second" }], "assistant-2");
    const second = await packSession(session as any, { dshHome: home });
    expect(second).toEqual([]);

    session.appendMessage("assistant", [{ type: "text", text: "third" }], "assistant-3");
    const third = await packSession(session as any, { dshHome: home });
    expect(third).toHaveLength(1);
    expect(third[0]).toMatchObject({ seq: resultSeq, fullSends: FULL_SENDS });
    const id = third[0]!.id;
    expect(id).toMatch(/^obs_[a-f0-9]{24}$/u);

    const archive = observationPath(runtimeRoot("obs-session", home), id);
    expect(await readFile(archive, "utf8")).toBe(body);
    expect((await stat(archive)).mode & 0o777).toBe(0o600);

    const events = session.events as any[];
    const original = events.find((event) => event.seq === resultSeq);
    expect(original.data.message.content[0].text).toBe(body);
    const projectionEvents = events.filter((event) => event.type === "sol-pi/observation-pack");
    expect(projectionEvents).toHaveLength(1);

    const derived = session.deriveMessages();
    const tool = derived.find((message) => message.role === "tool");
    expect(tool).toBeDefined();
    const placeholder = textOf(tool!.content);
    expect(placeholder).toMatch(/^\[large tool result replaced after its first 2 provider requests\]/u);
    expect(placeholder).toContain(`id: ${id}`);
    expect(placeholder).toContain("head line");
    expect(placeholder).toContain("tail line");

    const ledger = (await readFile(join(runtimeRoot("obs-session", home), "observation-pack", "ledger.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(ledger.map((entry) => entry.event)).toEqual(["full", "full", "placeholder"]);
    expect(ledger[2]).toMatchObject({ id, tool: "bash", sendNumber: 3 });
  });

  it("fails open when an existing content-addressed object has a hash mismatch", async () => {
    const ctx = new FakeContext();
    apply(ctx as any, {});
    const session = buildSession(ctx.sessions.projections);
    const body = `head\n${"x".repeat(THRESHOLD_BYTES + 100)}`;
    const observation = createObservation({ toolName: "bash", toolCallId: "call-1", text: body }, runtimeRoot(session.id, home))!;
    await ensureStored(observation);
    await writeFile(observation.filePath, "x".repeat(observation.bytes));
    session.appendMessage("assistant", [{ type: "text", text: "one" }], "assistant-1");
    session.appendMessage("assistant", [{ type: "text", text: "two" }], "assistant-2");
    addToolResult(session, body);
    // Move the result before the two assistant messages by counting only later assistants:
    // construct a fresh session where assistant messages follow the tool result.
    const session2 = buildSession(ctx.sessions.projections);
    session2.appendMessage("user", [{ type: "text", text: "go" }], "user-1");
    addToolResult(session2, body);
    session2.appendMessage("assistant", [{ type: "text", text: "one" }], "assistant-2");
    session2.appendMessage("assistant", [{ type: "text", text: "two" }], "assistant-3");
    await expect(packSession(session2 as any, { dshHome: home })).rejects.toThrow("hash mismatch");
  });

  it("recalls exact bytes through paged obs_recall with header and ledger", async () => {
    const ctx = new FakeContext();
    apply(ctx as any, {});
    const session = buildSession(ctx.sessions.projections);
    const body = `utf8: luna ☾\n${"0123456789abcdef\n".repeat(1_200)}final line`;
    const observation = createObservation({ toolName: "bash", toolCallId: "call-1", text: body }, runtimeRoot(session.id, home))!;
    await ensureStored(observation);
    const agent = fakeAgent(session);
    let offset = 0;
    let recalled = "";
    let pages = 0;
    for (;;) {
      const { result, value } = await runTool(ctx, "obs_recall", { id: observation.id, offset }, { agent });
      expect(result.isError).toBe(false);
      const output = textOf(result.content);
      const lines = output.split("\n");
      expect(lines[0]).toBe(`[obs_recall id=${observation.id} offset=${offset} next_offset=${value.nextOffset} eof=${value.eof}]`);
      expect(lines[1]!).toBe(`[chunk_bytes=${value.bytes} chunk_lines=${value.lines}; use next_offset to continue]`);
      const remaining = output.slice(lines[0]!.length + 1 + lines[1]!.length + 1);
      expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(16 * 1024);
      expect(countLines(output)).toBeLessThanOrEqual(400);
      recalled += remaining;
      pages += 1;
      offset = value.nextOffset;
      if (value.eof) break;
      expect(pages).toBeLessThan(200);
    }
    expect(recalled).toBe(body);
    expect(Buffer.from(recalled, "utf8")).toEqual(Buffer.from(body, "utf8"));
    const ledger = (await readFile(join(runtimeRoot(session.id, home), "observation-pack", "ledger.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(ledger.filter((entry) => entry.event === "recall").length).toBe(pages);
  });

  it("rejects unknown ids and invalid offsets in obs_recall", async () => {
    const ctx = new FakeContext();
    apply(ctx as any, {});
    const session = buildSession(ctx.sessions.projections);
    const agent = fakeAgent(session);
    const unknown = await runTool(ctx, "obs_recall", { id: "obs_000000000000000000000000", offset: 0 }, { agent });
    expect(unknown.result.isError).toBe(true);
    expect(textOf(unknown.result.content)).toContain("Unknown observation id");
    const invalid = await runTool(ctx, "obs_recall", { id: "bad", offset: 0 }, { agent });
    expect(invalid.result.isError).toBe(true);
  });

  it("mounts whenever the row is active and ignores legacy SoL-Pi JSON feature flags", async () => {
    await writeFile(join(home, "sol-pi.json"), JSON.stringify({ version: 1, observationPack: false }));
    const ctx = new FakeContext();
    apply(ctx as any, {});
    expect(ctx.tools.registered.map((tool) => tool.name)).toEqual(["obs_recall"]);
    expect(ctx.sessions.projections).toHaveLength(1);
    expect(ctx.listeners.get("agent/pre-step")).toHaveLength(1);
  });

  it("uses configured thresholdBytes and fullSends values", async () => {
    const ctx = new FakeContext();
    apply(ctx as any, { thresholdBytes: 100, fullSends: 1 });
    const session = buildSession(ctx.sessions.projections);
    session.appendMessage("user", [{ type: "text", text: "go" }], "user-1");
    const body = `head line\n${"middle line\n".repeat(20)}tail line\n`;
    const resultSeq = addToolResult(session, body);
    session.appendMessage("assistant", [{ type: "text", text: "one" }], "assistant-1");
    const agent = fakeAgent(session);
    const signal = new AbortController().signal;
    await ctx.waterfall("agent/pre-step", { agent, signal }, async () => ({ kind: "enter", messages: [] }));
    const events = session.events.filter((event: any) => event.type === "sol-pi/observation-pack");
    expect(events).toHaveLength(1);
    expect(events[0].data.targets[0]).toMatchObject({ seq: resultSeq, fullSends: 1 });
  });

  it("replaces exact placeholder by seq during pure projection replay", () => {
    const root = join(home, "runtime");
    const body = `head\n${"line\n".repeat(3_000)}tail`;
    const observation = createObservation({ toolName: "bash", toolCallId: "call-1", text: body }, root)!;
    const message = toolMessage(body, "call-1", "tool-msg");
    const source = { type: "tool/result", seq: 3, time: 1, data: { turn: 1, step: 1, message }, surfaceOp: "append" };
    const event = {
      type: "sol-pi/observation-pack",
      seq: 4,
      time: 2,
      data: {
        targets: [{
          seq: 3,
          id: observation.id,
          contentHash: observation.contentHash,
          toolName: "bash",
          bytes: observation.bytes,
          lines: observation.lines,
          tokens: observation.tokens,
          fullSends: FULL_SENDS,
        }],
      },
    } as any;
    const context = {
      nodes: [3],
      events: [source],
      baseSeq: 3,
      messages: new Map(),
    } as any;
    const updates = observationPackProjection.project(event, context);
    const projected = updates.get(3 as any)!;
    expect(projected.id).toBe(message.id);
    expect(projected.role).toBe("tool");
    expect(textOf(projected.content)).toBe(placeholderFor(observation));
    expect(message.content[0]).toMatchObject({ type: "text", text: body });

    const bad = structuredClone(event);
    bad.data.targets[0].contentHash = "0".repeat(64);
    expect(() => observationPackProjection.project(bad, context)).toThrow("content hash mismatch");
    const notNode = structuredClone(event);
    notNode.data.targets[0].seq = 9;
    expect(() => observationPackProjection.project(notNode, context)).toThrow("not a current surface node");
  });

  it("reads only requested recall windows from storage", async () => {
    const root = join(home, "chunks");
    const body = "a".repeat(11_000) + "\n" + "b".repeat(500);
    const observation = createObservation({ toolName: "bash", toolCallId: "call-1", text: body }, root)!;
    await ensureStored(observation);
    const chunk = await readRecallChunk(observation.filePath, 0, { maxBytes: 100, maxLines: 2 });
    expect(chunk.text).toBe("a".repeat(100));
    expect(chunk.nextOffset).toBe(100);
    expect(chunk.eof).toBe(false);
    await expect(readRecallChunk(observation.filePath, 20_000, { maxBytes: 100, maxLines: 2 })).rejects.toThrow("exceeds observation size");
  });
});
