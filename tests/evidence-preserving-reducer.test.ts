import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { archiveBody, archiveRoot } from "../src/evidence-preserving-reducer/archive.js";
import {
  DIAGNOSTIC_COMMAND,
  loadReducerConfig,
  REDUCER_RECEIPT_PREFIX,
  REDUCER_RECEIPT_SCHEMA,
} from "../src/evidence-preserving-reducer/index.js";
import { apply } from "../src/evidence-preserving-reducer/index.js";
import { validateReceipt } from "../src/evidence-preserving-reducer/receipt.js";
import { reducerRoot } from "../src/runtime-paths.js";
import {
  FakeContext,
  FakeSession,
  cleanupDirs,
  fakeAgent,
  tempDir,
  textOf,
  withDshHome,
} from "./helpers.js";

const dirs: string[] = [];
let home: string;
let restoreHome: () => void;

beforeEach(async () => {
  home = await tempDir("sol-pi-reducer-home-");
  dirs.push(home);
  restoreHome = withDshHome(home);
});

afterEach(async () => {
  restoreHome();
  await cleanupDirs(dirs);
});

function inputText(options: any): string {
  return options.messages[0].content[0].text as string;
}

function sourceHash(input: string): string {
  const match = input.match(/source_sha256=([a-f0-9]{64})/u);
  if (!match?.[1]) throw new Error("request omitted source hash");
  return match[1];
}

interface LlmCall {
  readonly options: any;
}

function fakeLlm(
  receiptFactory: (input: string) => unknown,
  options: { providers?: string[]; finish?: "stop" | "error"; throwError?: Error } = {},
) {
  const calls: LlmCall[] = [];
  const providers = options.providers ?? ["openai-codex"];
  return {
    calls,
    service: {
      listProviders: () => providers.map((id) => ({ id })),
      async *stream(requestOptions: any) {
        calls.push({ options: requestOptions });
        if (options.throwError) throw options.throwError;
        if (options.finish === "error") {
          yield { type: "finish", reason: { kind: "error", failure: { message: "model call failed", code: "PROVIDER_ERROR" } } } as any;
          return;
        }
        const receipt = receiptFactory(inputText(requestOptions));
        const text = typeof receipt === "string" ? receipt : JSON.stringify(receipt);
        yield { type: "block-start", index: 0, blockType: "text" } as any;
        yield { type: "text-delta", index: 0, text } as any;
        yield { type: "block-end", index: 0, block: { type: "text", text } } as any;
        yield { type: "usage", usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } } as any;
        yield { type: "finish", reason: { kind: "stop" } } as any;
      },
    },
  };
}

function failureReceipt(input: string, signal: string) {
  return {
    schema: REDUCER_RECEIPT_SCHEMA,
    source_sha256: sourceHash(input),
    status: "failure",
    uncertain: false,
    evidence: [{ kind: "failure", quote: signal }],
  };
}

async function setup(receiptFactory: (input: string) => unknown, llmOptions?: Parameters<typeof fakeLlm>[1]) {
  const llm = fakeLlm(receiptFactory, llmOptions);
  const ctx = new FakeContext();
  ctx.provide("llm", llm.service);
  ctx.provide("tools", ctx.tools);
  const session = new FakeSession("reducer-session", join(home, "work"));
  const agent = fakeAgent(session);
  apply(ctx as any, { enabled: true });
  return { ctx, llm, session, agent };
}

function bashExec(agent: any, args: unknown = { command: "pytest -q" }, callId = "call-1") {
  return {
    token: Symbol("exec"),
    callId,
    rootCallId: callId,
    name: "bash",
    arguments: args,
    agent,
    signal: new AbortController().signal,
  } as any;
}

async function runPostExecute(ctx: FakeContext, exec: any, result: any) {
  return await ctx.waterfall("tools/post-execute", exec, result, async () => ({ kind: "accept" }));
}

describe("Evidence-Preserving Reducer", () => {
  it("archives by content hash with perms and detects integrity failures", async () => {
    const root = await tempDir("reducer-archive-");
    dirs.push(root);
    const body = "ERROR archive body\n".repeat(200);
    const archived = await archiveBody(root, body);
    expect(archived.hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(archived.bytes).toBe(Buffer.byteLength(body, "utf8"));
    expect(await readFile(archived.path, "utf8")).toBe(body);
    expect((await stat(archived.path)).mode & 0o777).toBe(0o600);
    expect((await archiveBody(root, body)).path).toBe(archived.path);
    await writeFile(archived.path, body.replace("ERROR", "FATAL"));
    await expect(archiveBody(root, body)).rejects.toThrow("Reducer archive integrity failure");
  });

  it("validates receipt schema, source hash, status, and exact quotations", async () => {
    const root = await tempDir("reducer-receipt-");
    dirs.push(root);
    const signal = "E   AssertionError: expected 4 but received 5";
    const body = ["pytest session starts", signal, "FAILED tests/test_math.py::test_addition", ".".repeat(200)].join("\n");
    const archived = await archiveBody(root, body);
    const valid = JSON.stringify({
      schema: REDUCER_RECEIPT_SCHEMA,
      source_sha256: archived.hash,
      status: "failure",
      uncertain: false,
      evidence: [
        { kind: "failure", quote: signal },
        { kind: "failure", quote: signal },
        { kind: "target", quote: "FAILED tests/test_math.py::test_addition" },
      ],
    });
    const checked = validateReceipt(valid, archived, body, true);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.value.evidence).toHaveLength(2);
      expect(checked.value.evidence[0]).toMatchObject({ kind: "failure", line: 2, quote: signal });
    }
    const invented = JSON.stringify({
      schema: REDUCER_RECEIPT_SCHEMA,
      source_sha256: archived.hash,
      status: "failure",
      uncertain: false,
      evidence: [{ kind: "failure", quote: "ERROR invented failure" }],
    });
    expect(validateReceipt(invented, archived, body, true)).toEqual({ ok: false, reason: "unverifiable-quote" });
    const missingFailure = JSON.stringify({
      schema: REDUCER_RECEIPT_SCHEMA,
      source_sha256: archived.hash,
      status: "failure",
      uncertain: false,
      evidence: [{ kind: "summary", quote: "pytest session starts" }],
    });
    expect(validateReceipt(missingFailure, archived, body, true)).toEqual({ ok: false, reason: "missing-failure-evidence" });
    const wrongStatus = JSON.stringify({
      schema: REDUCER_RECEIPT_SCHEMA,
      source_sha256: archived.hash,
      status: "success",
      uncertain: false,
      evidence: [],
    });
    expect(validateReceipt(wrongStatus, archived, body, true)).toEqual({ ok: false, reason: "schema-mismatch" });
    expect(validateReceipt("not json", archived, body, true)).toEqual({ ok: false, reason: "invalid-json" });
  });

  it("reduces a failing bash result to a verified receipt and preserves the original archive", async () => {
    const signal = "ERROR real failure";
    const body = `${signal}\n${"diagnostic output\n".repeat(400)}`;
    const { ctx, llm, agent, session } = await setup((input) => failureReceipt(input, signal));
    const exec = bashExec(agent);
    const result = { isError: true, content: [{ type: "text", text: body }], error: { message: body } };
    const decision = await runPostExecute(ctx, exec, result);
    expect(decision.kind).toBe("accept");
    const receipt = textOf(decision.content);
    expect(receipt).toMatch(new RegExp(`^${REDUCER_RECEIPT_PREFIX}\\n`, "u"));
    expect(receipt).toContain("status=failure");
    expect(receipt).toContain("reducer_model=gpt-5.6-luna");
    expect(receipt).toContain("reducer_provider=openai-codex");
    expect(receipt).toContain("reducer_total_tokens=30");
    const sourcePath = receipt.match(/^source_artifact=(.+)$/mu)?.[1];
    expect(sourcePath).toBeTruthy();
    expect(await readFile(sourcePath!, "utf8")).toBe(body);
    expect((await stat(sourcePath!)).mode & 0o777).toBe(0o600);
    expect(sourcePath!.startsWith(reducerRoot("reducer-session"))).toBe(true);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]!.options).toMatchObject({
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      maxTokens: 2_048,
    });
    expect(inputText(llm.calls[0]!.options)).toContain("<untrusted_log>");
    const journal = (await readFile(join(archiveRoot(loadReducerConfig(reducerRoot("reducer-session"))), "journal.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(journal.map((entry) => entry.kind)).toEqual(["candidate", "provider_response", "applied"]);
    expect(journal.every((entry) => entry.schema === "sol-pi-evidence-preserving-reducer/1")).toBe(true);
    expect(session.id).toBe("reducer-session");
  });

  it("fails open with the original result when quotes are invented or the model errors", async () => {
    const signal = "ERROR real failure";
    const body = `${signal}\n${"diagnostic output\n".repeat(400)}`;
    const invented = await setup((input) => ({
      schema: REDUCER_RECEIPT_SCHEMA,
      source_sha256: sourceHash(input),
      status: "failure",
      uncertain: false,
      evidence: [{ kind: "failure", quote: "ERROR invented failure" }],
    }));
    const result = { isError: true, content: [{ type: "text", text: body }], error: { message: body } };
    const exec = bashExec(invented.agent);
    const original = structuredClone(result);
    const decision = await runPostExecute(invented.ctx, exec, result);
    expect(decision).toEqual({ kind: "accept" });
    expect(result).toEqual(original);
    const journal1 = await readFile(join(reducerRoot("reducer-session"), "evidence-preserving-reducer", "journal.jsonl"), "utf8");
    expect(journal1).toContain('"reason":"unverifiable-quote"');

    const errored = await setup(failureReceipt as any, { finish: "error" });
    const decision2 = await runPostExecute(errored.ctx, bashExec(errored.agent), result);
    expect(decision2).toEqual({ kind: "accept" });
    const journal2 = await readFile(join(reducerRoot("reducer-session"), "evidence-preserving-reducer", "journal.jsonl"), "utf8");
    expect(journal2).toContain('"reason":"model-response-error"');
  });

  it("reduces fused then_run output while preserving mutation confirmation and marker", async () => {
    const signal = "PASS test target completed";
    const body = `${signal}\n${"diagnostic output\n".repeat(400)}`;
    const { ctx, agent } = await setup((input) => ({
      schema: REDUCER_RECEIPT_SCHEMA,
      source_sha256: sourceHash(input),
      status: "success",
      uncertain: false,
      evidence: [{ kind: "summary", quote: signal }],
    }));
    const confirmation = "<path>/work/target.ts</path>\n<type>file</type>\n<content>\nCreated file\n</content>";
    const exec = {
      ...bashExec(agent, { file_path: "target.ts", content: "x", then_run: { command: "npm test" } }),
      name: "write",
      callId: "write-1",
      rootCallId: "write-1",
    };
    const result = {
      isError: false,
      content: [
        { type: "text", text: confirmation },
        { type: "text", text: `[then_run:succeeded]\n${body}` },
      ],
    };
    const decision = await runPostExecute(ctx, exec, result);
    expect(decision.kind).toBe("accept");
    const blocks = decision.content as { type: string; text: string }[];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.text).toBe(confirmation);
    expect(blocks[1]!.text).toContain("[then_run:succeeded]\n");
    expect(blocks[1]!.text).toContain(REDUCER_RECEIPT_PREFIX);
    expect(blocks[1]!.text).not.toContain("diagnostic output");
  });

  it("skips small, non-diagnostic, and nested results without journaling or model calls", async () => {
    const { ctx, llm, agent } = await setup((input) => failureReceipt(input, "ERROR real failure"));
    const body = `ERROR real failure\n${"diagnostic output\n".repeat(400)}`;
    const small = { isError: true, content: [{ type: "text", text: "ERROR short" }] };
    expect(await runPostExecute(ctx, bashExec(agent, { command: "pytest -q" }), small)).toEqual({ kind: "accept" });
    const nonDiagnostic = { isError: true, content: [{ type: "text", text: body }] };
    expect(await runPostExecute(ctx, bashExec(agent, { command: "rg symbol src" }), nonDiagnostic)).toEqual({ kind: "accept" });
    const nestedExec = { ...bashExec(agent), parent: { token: Symbol("p"), host: undefined } };
    expect(await runPostExecute(ctx, nestedExec, nonDiagnostic)).toEqual({ kind: "accept" });
    expect(llm.calls).toHaveLength(0);
    expect(DIAGNOSTIC_COMMAND.test("pytest -q")).toBe(true);
    expect(DIAGNOSTIC_COMMAND.test("lake build")).toBe(true);
    expect(DIAGNOSTIC_COMMAND.test("rg test src")).toBe(false);
  });

  it("fails open when no reducer provider or model is configured", async () => {
    const body = `ERROR real failure\n${"diagnostic output\n".repeat(400)}`;
    const { ctx, llm, agent } = await setup((input) => failureReceipt(input, "ERROR real failure"), { providers: [] });
    const result = { isError: true, content: [{ type: "text", text: body }] };
    expect(await runPostExecute(ctx, bashExec(agent), result)).toEqual({ kind: "accept" });
    expect(llm.calls).toHaveLength(0);
    const journal = await readFile(join(reducerRoot("reducer-session"), "evidence-preserving-reducer", "journal.jsonl"), "utf8");
    expect(journal).toContain('"reason":"reducer-model-unavailable"');
  });

  it("uses configured reducer provider/model and does nothing when disabled", async () => {
    await writeFile(join(home, "sol-pi.json"), JSON.stringify({
      version: 1,
      evidencePreservingReducer: true,
      evidencePreservingReducerProvider: "custom-provider",
      evidencePreservingReducerModel: "custom-model",
    }));
    const signal = "ERROR custom failure";
    const body = `${signal}\n${"diagnostic output\n".repeat(400)}`;
    const llm = fakeLlm((input) => ({
      schema: REDUCER_RECEIPT_SCHEMA,
      source_sha256: sourceHash(input),
      status: "failure",
      uncertain: false,
      evidence: [{ kind: "failure", quote: signal }],
    }), { providers: ["custom-provider"] });
    const ctx = new FakeContext();
    ctx.provide("llm", llm.service);
    ctx.provide("tools", ctx.tools);
    apply(ctx as any, {});
    const session = new FakeSession("custom-session", join(home, "work"));
    const agent = fakeAgent(session);
    const result = { isError: true, content: [{ type: "text", text: body }] };
    const decision = await runPostExecute(ctx, bashExec(agent), result);
    expect(decision.kind).toBe("accept");
    expect(llm.calls[0]!.options).toMatchObject({ provider: "custom-provider", model: "custom-model" });

    await rm(join(home, "sol-pi.json"));
    const disabledCtx = new FakeContext();
    apply(disabledCtx as any, { enabled: false });
    expect(disabledCtx.listeners.get("tools/post-execute")).toBeUndefined();
  });
});
