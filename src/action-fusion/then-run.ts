import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Context } from "@deepseek-ai/cordis";
import { ToolArgsError, type ToolRunContext } from "@deepseek-ai/dsh-tools";
import { withFusedFileQueue } from "./file-queue.js";
import { getService } from "./sandbox.js";

export const THEN_RUN_SUCCEEDED = "[then_run:succeeded]";
export const THEN_RUN_FAILED = "[then_run:failed]";
export const THEN_RUN_SKIPPED = "[then_run:skipped]";

export type ThenRunStatus = "none" | "succeeded" | "failed" | "skipped";

export interface ThenRunInput {
  command: string;
  timeout?: number;
}

export interface ThenRunRecord {
  readonly status: ThenRunStatus;
  readonly text?: string;
  readonly isError?: boolean;
}

interface CollectedOutput {
  readonly text: string;
  readonly truncated?: boolean;
  readonly spillPath?: string;
}

interface ShellRunResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly timeoutMs?: number;
  readonly stdout: CollectedOutput;
  readonly stderr: CollectedOutput;
  readonly sandbox?: { readonly mode: string; readonly denied: boolean };
}

interface ShellService {
  readonly sandboxMode?: string;
  resolve(request: {
    command: string;
    workdir?: string;
    timeoutMs?: number;
    onExpiry?: "kill" | "none";
    signal?: AbortSignal;
    sandboxPolicy?: unknown;
  }): unknown;
  execute(spec: unknown): Promise<{ result(): Promise<ShellRunResult> }>;
}

interface SandboxPolicyService {
  resolve(options: { session?: unknown }): unknown;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SKIPPED_REASON = "The file mutation did not complete successfully; the command was not run.";

async function fileSha256(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

export async function assertUnchangedBeforeCommand(
  path: string,
  yieldForInterference: () => Promise<void> = () => new Promise<void>((resolve) => setImmediate(resolve)),
): Promise<void> {
  try {
    const mutationHash = await fileSha256(path);
    await yieldForInterference();
    const commandHash = await fileSha256(path);
    if (mutationHash !== commandHash) {
      throw new Error("target content changed after the fused mutation");
    }
  } catch (error) {
    throw new Error(`${THEN_RUN_SKIPPED} ${errorText(error)}; the command was not run.`);
  }
}

function streamText(output: CollectedOutput | undefined): string {
  if (output === undefined) return "";
  if (!output.truncated) return output.text;
  const notice = `[output truncated; full output: ${output.spillPath ?? "(unavailable)"}]`;
  return output.text.length === 0 ? notice : `${output.text}\n${notice}`;
}

function renderCommandOutput(result: ShellRunResult): { failed: boolean; output: string } {
  let body = streamText(result.stdout);
  const err = streamText(result.stderr);
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith("\n")) body += "\n";
    body += `[stderr]\n${err}`;
  }
  const markers: string[] = [];
  if (result.sandbox?.denied) markers.push(`[sandbox: file access denied under ${result.sandbox.mode} mode]`);
  if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs ?? 0}ms]`);
  if (result.aborted) markers.push("[aborted]");
  if (result.signal !== null) markers.push(`[killed by signal: ${result.signal}]`);
  else if (result.exitCode !== 0) markers.push(`[exit code: ${result.exitCode}]`);
  for (const marker of markers) {
    if (body.length > 0 && !body.endsWith("\n")) body += "\n";
    body += marker;
  }
  if (body.length > 0 && !body.endsWith("\n")) body += "\n";
  return {
    failed: Boolean(result.sandbox?.denied) || result.timedOut || result.aborted || result.signal !== null || result.exitCode !== 0,
    output: body.replace(/\n+$/u, ""),
  };
}

async function executeCommand(
  ctx: Context,
  thenRun: ThenRunInput,
  cwd: string | undefined,
  exec: ToolRunContext,
): Promise<{ failed: boolean; output: string }> {
  if (typeof thenRun.command !== "string" || thenRun.command.trim().length === 0) {
    throw new ToolArgsError(["then_run.command must be a non-empty string"]);
  }
  let timeoutMs: number | undefined;
  if (thenRun.timeout !== undefined) {
    if (!Number.isFinite(thenRun.timeout) || thenRun.timeout <= 0) {
      throw new ToolArgsError(["then_run.timeout must be a positive number of seconds"]);
    }
    timeoutMs = thenRun.timeout * 1000;
  }
  const shell = getService<ShellService>(ctx, "shell");
  if (shell === undefined) {
    return { failed: true, output: "shell service is unavailable" };
  }
  const sandboxPolicy = shell.sandboxMode === undefined
    ? undefined
    : getService<SandboxPolicyService>(ctx, "sandboxPolicy")?.resolve(
        exec.agent === undefined ? {} : { session: exec.agent.session },
      );
  const request = {
    command: thenRun.command,
    ...(cwd === undefined ? {} : { workdir: cwd }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    signal: exec.signal,
    ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
  };
  const spec = shell.resolve(request);
  const handle = await shell.execute(spec);
  const result = await handle.result();
  return renderCommandOutput(result);
}

export interface FusedMutationOptions<T> {
  readonly toolCallId: string;
  readonly absolutePath: string;
  readonly thenRun: ThenRunInput | undefined;
  readonly mutate: () => Promise<T>;
  readonly ctx: Context;
  readonly exec: ToolRunContext;
  readonly cwd: string | undefined;
}

export interface FusedMutationOutcome<T> {
  readonly value: T;
  readonly record: ThenRunRecord;
}

export async function runFusedMutation<T>(
  options: FusedMutationOptions<T>,
): Promise<FusedMutationOutcome<T>> {
  const { absolutePath, thenRun, mutate, ctx, exec, cwd } = options;
  return withFusedFileQueue(absolutePath, async () => {
    let value: T;
    try {
      value = await mutate();
    } catch (error) {
      if (thenRun !== undefined) {
        throw new Error(`${errorText(error)}\n\n${THEN_RUN_SKIPPED} ${SKIPPED_REASON}`, { cause: error });
      }
      throw error;
    }
    if (thenRun === undefined) {
      return { value, record: { status: "none" } };
    }
    try {
      await assertUnchangedBeforeCommand(absolutePath);
    } catch (error) {
      return { value, record: { status: "skipped", text: errorText(error), isError: true } };
    }
    try {
      const result = await executeCommand(ctx, thenRun, cwd, exec);
      if (result.failed) {
        return {
          value,
          record: {
            status: "failed",
            text: result.output.length > 0 ? `${THEN_RUN_FAILED}\n${result.output}` : THEN_RUN_FAILED,
            isError: true,
          },
        };
      }
      return {
        value,
        record: {
          status: "succeeded",
          text: result.output.length > 0 ? `${THEN_RUN_SUCCEEDED}\n${result.output}` : THEN_RUN_SUCCEEDED,
        },
      };
    } catch (error) {
      return {
        value,
        record: { status: "failed", text: `${THEN_RUN_FAILED}\n${errorText(error)}`, isError: true },
      };
    }
  });
}
