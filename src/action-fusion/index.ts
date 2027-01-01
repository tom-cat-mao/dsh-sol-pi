import type { Context, Volatile } from "@deepseek-ai/cordis";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { FsEditRequest, FsTarget, FsWriteIntent } from "@deepseek-ai/dsh-fs";
import {
  defineTool,
  ToolArgsError,
  type DiffCallView,
  type DiffResultView,
  type ParameterSchemaSpec,
  type ToolDefinition,
  type ToolExecution,
  type ToolResult,
  type ToolRunContext,
} from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import { configValue, type ConfigSlot } from "../volatile.js";
import { resolveToolPath } from "./file-queue.js";
import {
  escalationModes,
  getService,
  mapMutationError,
  resolveMutationPolicy,
  sandboxSchemaFields,
} from "./sandbox.js";
import {
  runFusedMutation,
  THEN_RUN_FAILED,
  THEN_RUN_SKIPPED,
  THEN_RUN_SUCCEEDED,
  type ThenRunInput,
  type ThenRunRecord,
} from "./then-run.js";

export const name = "sol-pi-action-fusion";
export const inject = ["agents", "tools", "fs", "systemPrompt", "workingDirectory"];

export interface Config {
  thenRunDefaultTimeoutSeconds: number;
}

export interface PluginConfig {
  thenRunDefaultTimeoutSeconds: Volatile<Config["thenRunDefaultTimeoutSeconds"]>;
}

export const Config: z<Partial<Config>, PluginConfig> = z.object({
  thenRunDefaultTimeoutSeconds: z.number().step(1).min(0).max(3600).default(0)
    .description("Default timeout in seconds for then_run when omitted; 0 leaves no default timeout.")
    .volatile(),
});

const EDIT_THEN_RUN_DESCRIPTION =
  "Command to run next on this file after the edit succeeds — e.g. run, build, start/restart, install, or check it; optional timeout in seconds. Skipped if the edit fails; a non-zero exit is reported but keeps the edit.";
const WRITE_THEN_RUN_DESCRIPTION =
  "Command to run next on this file after the write succeeds — e.g. run, build, start/restart, install, or check it; optional timeout in seconds. Skipped if the write fails; a non-zero exit is reported but keeps the write.";

function thenRunSchema(description: string) {
  return {
    type: "object" as const,
    additionalProperties: false,
    description,
    properties: {
      command: { type: "string" as const, required: true as const, description: "Bash command to run" },
      timeout: {
        type: "number" as const,
        description: "Timeout in seconds (optional, no default timeout)",
      },
    },
  };
}

function parseWriteArgs(args: { file_path: string; content: string }): { filePath: string; content: string } {
  if (args.file_path.trim().length === 0) throw new ToolArgsError(["file_path must be a non-empty string"]);
  return { filePath: args.file_path, content: args.content };
}

function parseEditArgs(args: {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}): { filePath: string; oldString: string; newString: string; replaceAll: boolean } {
  if (args.file_path.trim().length === 0) throw new ToolArgsError(["file_path must be a non-empty string"]);
  if (args.old_string.length === 0) throw new ToolArgsError(["old_string must be a non-empty string"]);
  if (args.old_string === args.new_string) {
    throw new ToolArgsError(["old_string and new_string must differ"]);
  }
  return {
    filePath: args.file_path,
    oldString: args.old_string,
    newString: args.new_string,
    replaceAll: args.replace_all ?? false,
  };
}

function formatWriteOutput(displayPath: string, outcome: { operation?: string }): string {
  const verb = outcome.operation === "create" ? "Created" : "Updated";
  return `<path>${displayPath}</path>
<type>file</type>
<content>
${verb} file
</content>`;
}

function formatEditOutput(displayPath: string, replaceAll: boolean): string {
  return replaceAll
    ? `The file ${displayPath} has been updated. All occurrences were successfully replaced.`
    : `The file ${displayPath} has been updated successfully.`;
}

function computeHunkDiffs(path: string, before: string, after: string) {
  if (before === after) return [];
  return [{ path, oldText: before, newText: after }];
}

function diffsFromMeta(meta: unknown) {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return undefined;
  const diffs = (meta as Record<string, unknown>).diffs;
  if (!Array.isArray(diffs) || diffs.length === 0) return undefined;
  return diffs as { path: string; oldText: string | null; newText: string }[];
}

function pathFromMeta(meta: unknown): string | undefined {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return undefined;
  const path = (meta as Record<string, unknown>).path;
  return typeof path === "string" && path.length > 0 ? path : undefined;
}

function recordFrom(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function sessionCwd(ctx: Context, exec: ToolExecution): Promise<string | undefined> {
  if (exec.agent === undefined) return undefined;
  const workingDirectory = getService<{ ensure(agent: unknown, signal?: AbortSignal): Promise<string> }>(
    ctx,
    "workingDirectory",
  );
  if (workingDirectory !== undefined) return workingDirectory.ensure(exec.agent, exec.signal);
  return exec.agent.session.header.cwd;
}

function thenRunInput(args: Record<string, unknown>, defaultTimeoutSeconds: number): ThenRunInput | undefined {
  const raw = args.then_run;
  if (raw === undefined) return undefined;
  const record = recordFrom(raw);
  if (typeof record.command !== "string") {
    throw new ToolArgsError(["then_run.command must be a non-empty string"]);
  }
  if (record.timeout !== undefined && typeof record.timeout !== "number") {
    throw new ToolArgsError(["then_run.timeout must be a number"]);
  }
  const timeout = record.timeout ?? (defaultTimeoutSeconds > 0 ? defaultTimeoutSeconds : undefined);
  return {
    command: record.command,
    ...(timeout === undefined ? {} : { timeout }),
  };
}

export function apply(ctx: Context, config: Partial<Config> | PluginConfig = {}): void {
  const defaultTimeoutSeconds = (): number => configValue(config.thenRunDefaultTimeoutSeconds as ConfigSlot<number>, 0);
  const records = new WeakMap<ToolExecution, ThenRunRecord>();

  const createTools = (serviceCtx: Context): { writeTool: ToolDefinition; editTool: ToolDefinition } => {
  const ctx = serviceCtx;
  const paramsFor = (kind: "write" | "edit"): ParameterSchemaSpec => {
    const base: ParameterSchemaSpec = kind === "write"
      ? {
          file_path: {
            type: "string",
            required: true,
            description:
              "Path to write, resolved by the filesystem backend. Provide `file_path` before `content` in the arguments.",
          },
          content: { type: "string", required: true, description: "Full UTF-8 text content to write." },
        }
      : {
          file_path: {
            type: "string",
            required: true,
            description:
              "Path to edit, resolved by the filesystem backend. Provide `file_path` before `old_string` and `new_string` in the arguments.",
          },
          old_string: { type: "string", required: true, description: "Literal text to replace." },
          new_string: {
            type: "string",
            required: true,
            description: "Literal replacement text. Use an empty string to delete the match.",
          },
          replace_all: {
            type: "boolean",
            description: "Replace all matches. Defaults to false; when false, old_string must appear exactly once.",
          },
        };
    const parameters: ParameterSchemaSpec = { ...base };
    Object.assign(parameters, sandboxSchemaFields(ctx));
    parameters.then_run = thenRunSchema(kind === "write" ? WRITE_THEN_RUN_DESCRIPTION : EDIT_THEN_RUN_DESCRIPTION);
    return parameters;
  };

  const writeTool: ToolDefinition = defineTool({
    name: "write",
    guidance: {
      order: "TOOL_WRITE",
      text: "Read an existing file before overwriting it with write and prefer edit for targeted changes.",
      retirement: "The write tool is no longer available. Its guidance no longer applies.",
    },
    description: "Create or fully replace a UTF-8 text file.",
    parameters: paramsFor("write"),
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", required: true, description: "Canonical absolute path in the filesystem execution world." },
          operation: { type: "string", required: true, enum: ["create", "update"] },
          before: { required: true, oneOf: [{ type: "string" }, { type: "null" }] },
          after: { type: "string", required: true },
        },
      },
      render: (_args, value) => [{ type: "text", text: formatWriteOutput(value.path, value) }],
      presentationMeta: (_args, value) => ({
        operation: value.operation,
        path: value.path,
        diffs: value.before === null ? [] : computeHunkDiffs(value.path, value.before, value.after),
      }),
    },
    host: "bound",
    async execute(args, exec) {
      const rawPath = recordFrom(args).file_path;
      const thenRun = thenRunInput(args as Record<string, unknown>, defaultTimeoutSeconds());
      const cwd = await sessionCwd(ctx, exec);
      const outcome = await runFusedMutation({
        toolCallId: exec.callId,
        absolutePath: resolveToolPath(cwd ?? process.cwd(), typeof rawPath === "string" ? rawPath : "."),
        thenRun,
        ctx,
        exec,
        cwd,
        mutate: async () => {
          const input = parseWriteArgs(args as { file_path: string; content: string });
          const target = await ctx.fs.resolve(input.filePath, {
            ...(cwd === undefined ? {} : { cwd }),
            signal: exec.signal,
          });
          const policy = await resolveMutationPolicy(ctx, "write", args as Record<string, unknown>, exec);
          try {
            const intent = await ctx.waterfall(
              "fs/write-intent",
              target,
              exec,
              () => undefined,
            ) as FsWriteIntent | undefined;
            const result = await ctx.fs.writeText(target, input.content, intent, exec.signal, policy as never);
            const value = {
              path: ctx.fs.processPath(target),
              operation: result.operation,
              before: result.before,
              after: result.after,
            };
            ctx.emit("fs/observed", target, { kind: "present", version: result.version }, exec);
            return value;
          } catch (error) {
            throw mapMutationError(error, policy, target.displayPath);
          }
        },
      });
      if (thenRun !== undefined) records.set(exec, outcome.record);
      return outcome.value as { path: string; operation: "create" | "update"; before: string | null; after: string };
    },
    projectContent(exec, result) {
      const record = records.get(exec);
      if (record === undefined || record.text === undefined) return undefined;
      return [...result.content, { type: "text", text: record.text }];
    },
    presentCall(args): DiffCallView {
      const input = args as { file_path: string; content: string };
      return {
        card: "diff",
        title: `Write ${input.file_path}`,
        diffs: [{ path: input.file_path, oldText: null, newText: input.content }],
        locations: [{ path: input.file_path }],
      };
    },
    presentResult(args, result: ToolResult): DiffResultView | undefined {
      if (result.isError) return undefined;
      const input = args as { file_path: string; content: string };
      const diffs = diffsFromMeta(result.meta) ??
        [{ path: pathFromMeta(result.meta) ?? input.file_path, oldText: null, newText: input.content }];
      return { card: "diff", title: `Write ${input.file_path}`, diffs };
    },
  });

  const editTool: ToolDefinition = defineTool({
    name: "edit",
    guidance: {
      order: "TOOL_EDIT",
      text: "Read a file before editing it unless you just created or edited it in this session.",
      retirement: "The edit tool is no longer available. Its guidance no longer applies.",
    },
    description: "Edit an existing UTF-8 text file by replacing literal text.",
    parameters: paramsFor("edit"),
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", required: true, description: "Canonical absolute path in the filesystem execution world." },
          before: { type: "string", required: true },
          after: { type: "string", required: true },
        },
      },
      render: (args, value) => [{
        type: "text",
        text: formatEditOutput(value.path, (args as { replace_all?: boolean }).replace_all ?? false),
      }],
      presentationMeta: (_args, value) => ({
        path: value.path,
        diffs: computeHunkDiffs(value.path, value.before, value.after),
      }),
    },
    host: "bound",
    async execute(args, exec) {
      const rawPath = recordFrom(args).file_path;
      const thenRun = thenRunInput(args as Record<string, unknown>, defaultTimeoutSeconds());
      const cwd = await sessionCwd(ctx, exec);
      const outcome = await runFusedMutation({
        toolCallId: exec.callId,
        absolutePath: resolveToolPath(cwd ?? process.cwd(), typeof rawPath === "string" ? rawPath : "."),
        thenRun,
        ctx,
        exec,
        cwd,
        mutate: async () => {
          const input = parseEditArgs(args as never);
          const target = await ctx.fs.resolve(input.filePath, {
            ...(cwd === undefined ? {} : { cwd }),
            signal: exec.signal,
          });
          const policy = await resolveMutationPolicy(ctx, "edit", args as Record<string, unknown>, exec);
          try {
            const intent = await ctx.waterfall(
              "fs/edit-intent",
              target,
              exec,
              () => undefined,
            ) as { version: never } | undefined;
            const edit: FsEditRequest = {
              oldString: input.oldString,
              newString: input.newString,
              replaceAll: input.replaceAll,
            };
            const result = await ctx.fs.editText(target, edit, intent, exec.signal, policy as never);
            const value = {
              path: ctx.fs.processPath(target),
              before: result.before,
              after: result.after,
            };
            ctx.emit("fs/observed", target, { kind: "present", version: result.version }, exec);
            return value;
          } catch (error) {
            throw mapMutationError(error, policy, target.displayPath);
          }
        },
      });
      if (thenRun !== undefined) records.set(exec, outcome.record);
      return outcome.value as { path: string; before: string; after: string };
    },
    projectContent(exec, result) {
      const record = records.get(exec);
      if (record === undefined || record.text === undefined) return undefined;
      return [...result.content, { type: "text", text: record.text }];
    },
    presentCall(args): DiffCallView {
      const input = args as { file_path: string; old_string: string; new_string: string };
      return {
        card: "diff",
        title: `Edit ${input.file_path}`,
        diffs: [{ path: input.file_path, oldText: input.old_string || null, newText: input.new_string }],
        locations: [{ path: input.file_path }],
      };
    },
    presentResult(args, result: ToolResult): DiffResultView | undefined {
      if (result.isError) return undefined;
      const input = args as { file_path: string };
      const diffs = diffsFromMeta(result.meta);
      if (diffs === undefined) return undefined;
      return { card: "diff", title: `Edit ${input.file_path}`, diffs };
    },
  });

  return { writeTool, editTool };
  };

  const fibers = new Map<object, { dispose(): Promise<void> }>();
  const attach = (agent: { ctx: Context }): void => {
    if (fibers.has(agent) || !agent.ctx) return;
    const fiber = agent.ctx.inject(["tools"], (scope) => {
      const { writeTool, editTool } = createTools(ctx);
      scope.tools.register(writeTool);
      scope.tools.register(editTool);
    });
    fibers.set(agent, fiber as unknown as { dispose(): Promise<void> });
  };
  const detach = (agent: object): void => {
    const fiber = fibers.get(agent);
    if (fiber === undefined) return;
    fibers.delete(agent);
    void fiber.dispose().catch(() => {});
  };

  ctx.on("agent/created", async ({ agent }) => {
    attach(agent);
    return undefined;
  });
  ctx.on("agent/disposed", ({ agent }) => {
    detach(agent);
  });
  const agents = getService<{ list?(): readonly { ctx: Context }[] }>(ctx, "agents");
  if (agents === undefined) {
    const { writeTool, editTool } = createTools(ctx);
    ctx.tools.register(writeTool);
    ctx.tools.register(editTool);
  } else {
    for (const agent of agents.list?.() ?? []) attach(agent);
  }
  ctx.effect(() => async () => {
    const pending = [...fibers.values()];
    fibers.clear();
    await Promise.allSettled(pending.map((fiber) => fiber.dispose()));
  });

  ctx.on("tools/post-execute", async (exec, result, next) => {
    const record = records.get(exec);
    if (record === undefined || record.isError !== true) return next();
    const decision = await next();
    if (decision.kind === "block") return decision;
    const content: ContentBlock[] = decision.content ?? [...result.content];
    return { kind: "block", feedback: content };
  });
}

export { resolveToolPath, normalizeWindowsShellPath, withFusedFileQueue } from "./file-queue.js";
export {
  assertUnchangedBeforeCommand,
  THEN_RUN_FAILED,
  THEN_RUN_SKIPPED,
  THEN_RUN_SUCCEEDED,
  type ThenRunInput,
  type ThenRunStatus,
} from "./then-run.js";
