import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { FsError } from "@deepseek-ai/dsh-fs";
import type { ContentBlock, Message, ToolResultMessage } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";
import type { SessionMessageProjection } from "@deepseek-ai/dsh-session";
import type { ToolDefinition, ToolExecution, ToolResult } from "@deepseek-ai/dsh-tools";
import type { Context } from "@deepseek-ai/cordis";

export type Listener = (...args: any[]) => any;

export class FakeContext {
  readonly listeners = new Map<string, Listener[]>();
  readonly emitted: { name: string; args: unknown[] }[] = [];
  readonly warnings: string[] = [];
  readonly services = new Map<string, unknown>();
  readonly tools = {
    registered: [] as ToolDefinition[],
    register: (tool: ToolDefinition) => {
      this.tools.registered.push(tool);
      return () => {};
    },
  };
  readonly sessions = {
    projections: [] as SessionMessageProjection[],
    registerMessageProjection: (projection: SessionMessageProjection) => {
      this.sessions.projections.push(projection);
      return async () => {};
    },
  };
  readonly logger = { warn: (message: string) => this.warnings.push(message) };

  constructor(services: Record<string, unknown> = {}) {
    for (const [key, value] of Object.entries(services)) this.services.set(key, value);
  }

  provide(name: string, service: unknown): void {
    this.services.set(name, service);
    (this as any)[name] = service;
  }

  get(name: string): unknown {
    return this.services.get(name);
  }

  on(name: string, listener: Listener): () => void {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
    return () => {
      const current = this.listeners.get(name) ?? [];
      const index = current.indexOf(listener);
      if (index >= 0) current.splice(index, 1);
    };
  }

  emit(name: string, ...args: unknown[]): void {
    this.emitted.push({ name, args });
  }

  effect(fn: () => unknown): () => void {
    const dispose = fn();
    return () => {
      if (typeof dispose === "function") dispose();
    };
  }

  inject(_deps: readonly string[], callback: (scope: this) => void): { dispose(): Promise<void> } {
    callback(this);
    return { dispose: async () => {} };
  }

  async waterfall(name: string, ...input: unknown[]): Promise<any> {
    const args = [...input];
    const next = args.pop() as (() => Promise<any>) | undefined;
    const listeners = this.listeners.get(name) ?? [];
    const chain = [...listeners].reverse().reduce<any>(
      (nextFn, listener) => () => listener(...args, nextFn),
      () => (next ? next() : Promise.resolve({ kind: "allow" })),
    );
    return chain();
  }
}

export class FakeFs {
  sandboxMode: string | undefined;
  readonly writes: unknown[] = [];
  writeError: unknown;

  async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }) {
    const resolved = isAbsolute(path) ? path : resolve(opts?.cwd ?? process.cwd(), path);
    return { targetKey: resolved, displayPath: resolved } as any;
  }

  processPath(target: { displayPath: string }): string {
    return target.displayPath;
  }

  async writeText(target: { displayPath: string }, content: string, intent?: unknown) {
    this.writes.push({ target, content, intent });
    if (this.writeError !== undefined) throw this.writeError;
    const existed = existsSync(target.displayPath);
    const before = existed ? await readFile(target.displayPath, "utf8") : null;
    const parent = target.displayPath.slice(0, target.displayPath.lastIndexOf("/"));
    if (parent) await mkdir(parent, { recursive: true });
    await writeFile(target.displayPath, content, "utf8");
    return {
      operation: existed ? "update" : "create",
      version: String(Date.now()),
      before,
      after: content,
    };
  }

  async editText(target: { displayPath: string }, edit: { oldString: string; newString: string; replaceAll: boolean }) {
    const before = await readFile(target.displayPath, "utf8");
    const parts = before.split(edit.oldString);
    const count = parts.length - 1;
    if (count === 0) throw new FsError(`cannot edit ${target.displayPath}: literal text not found`, "FS_EDIT_NOT_FOUND");
    if (!edit.replaceAll && count !== 1) {
      throw new FsError(`cannot edit ${target.displayPath}: literal text is not unique`, "FS_AMBIGUOUS_EDIT");
    }
    const after = edit.replaceAll ? parts.join(edit.newString) : parts.join(edit.newString);
    await writeFile(target.displayPath, after, "utf8");
    return { version: String(Date.now()), before, after };
  }
}

export interface ShellResultLike {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  timeoutMs?: number;
  stdout: { text: string; truncated?: boolean; spillPath?: string };
  stderr: { text: string; truncated?: boolean; spillPath?: string };
  sandbox?: { mode: string; denied: boolean };
}

export class FakeShell {
  readonly specs: any[] = [];
  readonly commands: string[] = [];
  handler: ((spec: any) => Promise<ShellResultLike> | ShellResultLike) | undefined;

  resolve(request: any) {
    return {
      command: request.command,
      workdir: request.workdir ?? process.cwd(),
      timeoutMs: request.timeoutMs ?? 60_000,
      onExpiry: request.onExpiry ?? "kill",
      stdoutMaxBytes: 100_000,
      signal: request.signal,
      ...(request.sandboxPolicy === undefined ? {} : { sandboxPolicy: request.sandboxPolicy }),
    };
  }

  async execute(spec: any) {
    this.specs.push(spec);
    this.commands.push(spec.command);
    const handler = this.handler;
    return {
      result: async () =>
        handler
          ? await handler(spec)
          : { exitCode: 0, signal: null, timedOut: false, aborted: false, stdout: { text: "" }, stderr: { text: "" } },
    };
  }
}

export class FakeWorkingDirectory {
  constructor(private readonly cwd: string) {}
  async ensure(_agent: unknown, _signal?: AbortSignal): Promise<string> {
    return this.cwd;
  }
}

export class FakeSession {
  readonly id: string;
  readonly header: Record<string, unknown>;
  readonly events: any[] = [];
  private readonly nodes: number[] = [];
  readonly projections: readonly SessionMessageProjection[];
  contextWindow: number | undefined;
  private nextSeq = 0;

  constructor(id = "session-a", cwd = process.cwd(), projections: readonly SessionMessageProjection[] = []) {
    this.id = id;
    this.header = { version: 4, id, createdAt: 1, cwd, isSeeded: false };
    this.projections = projections;
  }

  get surface() {
    return {
      nodes: this.nodes,
      replaceGeneration: 0,
      contentGeneration: this.events.filter((event) => event.type === "sol-pi/observation-pack").length,
    };
  }

  snapshotEvents(): readonly any[] {
    return this.events;
  }

  requestContext(): { contextWindow?: number } | undefined {
    return this.contextWindow === undefined ? undefined : { contextWindow: this.contextWindow };
  }

  append(type: string, data: unknown, opts?: { surfaceOp?: unknown; sourceEventSeqs?: unknown }): any {
    const event = { type, seq: this.nextSeq++, time: Date.now(), data, ...(opts ?? {}) };
    this.events.push(event);
    if (type === "system/message" || type === "developer/message" || type === "user/message" || type === "assistant/message" || type === "tool/result") {
      const op = opts?.surfaceOp;
      if (op === undefined || op === "append" || typeof op === "object") this.nodes.push(event.seq);
    }
    return event;
  }

  appendMessage(role: "user" | "assistant", content: ContentBlock[], id?: string, extra: Record<string, unknown> = {}): any {
    const message = messageFor(role, content, id, extra);
    if (role === "user") return this.append("user/message", message);
    return this.append("assistant/message", { turn: 1, step: 1, message, stream: [] });
  }

  appendToolResult(text: string, toolCallId = "call-1", id = "tool-msg-1", isError = false): any {
    const message = toolMessage(text, toolCallId, id, isError);
    return this.append("tool/result", { turn: 1, step: 1, message });
  }

  deriveEventMessage(event: any): Message | null {
    const projected = this.projectedMessages();
    if (projected.has(event.seq)) return projected.get(event.seq)!;
    if (event.type === "user/message") return event.data;
    if (event.type === "system/message" || event.type === "developer/message" || event.type === "assistant/message") {
      return event.data.message.content.length === 0 ? null : event.data.message;
    }
    if (event.type === "tool/result") return event.data.message;
    return null;
  }

  deriveMessages(): Message[] {
    const projected = this.projectedMessages();
    const messages: Message[] = [];
    for (const seq of this.nodes) {
      const event = this.events.find((candidate) => candidate.seq === seq);
      if (!event) continue;
      const message = projected.get(seq) ?? this.deriveEventMessage(event);
      if (message) messages.push(message);
    }
    return messages;
  }

  private projectedMessages(): Map<number, Message> {
    const projected = new Map<number, Message>();
    for (let index = 0; index < this.events.length; index++) {
      const event = this.events[index]!;
      const projection = this.projections.find((item) => item.type === event.type);
      if (!projection) continue;
      const baseSeq = 0;
      const updates = projection.project(event, {
        nodes: this.nodes.filter((seq) => seq < event.seq),
        events: this.events.slice(0, index),
        baseSeq,
        messages: projected,
      } as any);
      for (const [seq, message] of updates) projected.set(seq, message);
    }
    return projected;
  }
}

export function messageFor(
  role: "user" | "assistant",
  content: ContentBlock[],
  id = `${role}-msg`,
  extra: Record<string, unknown> = {},
): any {
  if (role === "user") {
    return { id, role: "user", content, source: { kind: "user" }, ...extra };
  }
  return {
    id,
    role: "assistant",
    content,
    source: { kind: "model", provider: "test", model: "test" },
    ...extra,
  };
}

export function toolMessage(text: string, toolCallId = "call-1", id = "tool-msg-1", isError = false): ToolResultMessage {
  return {
    id: id as any,
    role: "tool",
    content: [{ type: "text", text }],
    source: { kind: "tool", callId: toolCallId as any },
    toolCallId: toolCallId as any,
    ...(isError ? { isError: true } : {}),
  } as ToolResultMessage;
}

export function fakeAgent(session: FakeSession): any {
  return {
    id: session.id,
    session,
    options: {},
    model: { current: () => ({ provider: "test", model: "test" }) },
    ctx: {},
  };
}

export function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export interface RunToolOptions {
  callId?: string;
  agent?: any;
  signal?: AbortSignal;
  parent?: unknown;
}

export async function runTool(
  ctx: FakeContext,
  name: string,
  args: unknown,
  options: RunToolOptions = {},
): Promise<{ result: any; value: any; exec: any }> {
  const definition = ctx.tools.registered.find((tool) => tool.name === name);
  if (!definition) throw new Error(`tool ${name} is not registered`);
  const callId = options.callId ?? "call-1";
  const exec: any = {
    token: Symbol("exec"),
    callId,
    rootCallId: callId,
    name,
    arguments: args,
    signal: options.signal ?? new AbortController().signal,
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    ...(options.parent === undefined ? {} : { parent: options.parent }),
    deferContext() {},
    concludeTurn() {},
  };
  let result: any;
  try {
    const value = await definition.execute(args as any, exec as any);
    const content = definition.output.render(args as any, value as any);
    const meta = definition.output.presentationMeta?.(args as any, value as any);
    result = { isError: false, value, content, ...(meta === undefined ? {} : { meta }) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = {
      isError: true,
      error: { message },
      content: [{ type: "text", text: `Error: ${message}` }],
    };
  }
  if (definition.projectContent) {
    const content = definition.projectContent(exec, result);
    if (content !== undefined) result = { ...result, content };
  }
  const decision = await ctx.waterfall(
    "tools/post-execute",
    exec,
    result,
    async () => ({ kind: "accept" }),
  );
  if (decision.kind === "block") {
    const message = textOf(decision.feedback);
    result = { ...result, isError: true, content: decision.feedback, error: { message } };
  } else if (decision.kind === "accept" && decision.content !== undefined) {
    result = { ...result, content: decision.content };
  }
  return { result, value: result.value, exec };
}

export async function tempDir(prefix = "dsh-sol-pi-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function cleanupDirs(paths: string[]): Promise<void> {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
}

export function withDshHome(root: string): () => void {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  return () => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  };
}
