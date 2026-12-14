import type { Context, Volatile } from "@deepseek-ai/cordis";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";
import { configValue, type ConfigSlot } from "../volatile.js";
import { reducerRoot } from "../runtime-paths.js";
import { archiveBody, archiveRoot, type ArchiveObject } from "./archive.js";
import { reducibleToolResult } from "./candidate.js";
import {
  DEFAULT_MIN_BYTES,
  DEFAULT_REDUCER_MODEL,
  DEFAULT_REDUCER_PROVIDER,
  DEFAULT_TIMEOUT_MS,
  DIAGNOSTIC_COMMAND,
  isRecord,
  LIKELY_SECRET,
  loadReducerConfig,
  REDUCER_RECEIPT_SCHEMA,
  sha256,
  type ReducerConfig,
  type ReducerConfigOptions,
} from "./config.js";
import { createJournal, type Journal } from "./journal.js";
import { callReducer, ReducerModelUnavailableError } from "./provider.js";
import { receiptText, validateReceipt } from "./receipt.js";

export const name = "sol-pi-evidence-preserving-reducer";
export const inject = ["tools"];

export interface Config {
  reducerModel: string;
  reducerProvider: string;
  minBytes: number;
  timeoutMs: number;
}

export interface PluginConfig {
  reducerModel: Volatile<Config["reducerModel"]>;
  reducerProvider: Volatile<Config["reducerProvider"]>;
  minBytes: Volatile<Config["minBytes"]>;
  timeoutMs: Volatile<Config["timeoutMs"]>;
}

export const Config: z<Partial<Config>, PluginConfig> = z.object({
  reducerProvider: z.string().min(1).max(256).default(DEFAULT_REDUCER_PROVIDER)
    .description("Provider id used for the auxiliary reducer model call.")
    .volatile(),
  reducerModel: z.string().min(1).max(256).default(DEFAULT_REDUCER_MODEL)
    .description("Model id used for the auxiliary reducer model call.")
    .volatile(),
  minBytes: z.number().step(1).min(1).max(100_000_000).default(DEFAULT_MIN_BYTES)
    .description("Minimum UTF-8 byte size of a reducible tool result before the reducer is called.")
    .volatile(),
  timeoutMs: z.number().step(1).min(1).max(3_600_000).default(DEFAULT_TIMEOUT_MS)
    .description("Maximum time in milliseconds for one reducer model call.")
    .volatile(),
});

function errorName(error: unknown): string | undefined {
  return isRecord(error) && typeof error.name === "string" ? error.name : undefined;
}

export interface ReducedToolResult {
  readonly content: ContentBlock[];
}

export async function reduceToolResult(
  ctx: Context,
  journal: Journal,
  config: ReducerConfig,
  event: {
    readonly toolName: string;
    readonly toolCallId: string;
    readonly input: unknown;
    readonly content: readonly ContentBlock[];
    readonly isError: boolean;
    readonly value?: unknown;
  },
  signal?: AbortSignal,
): Promise<ReducedToolResult | undefined> {
  const reducible = reducibleToolResult({
    toolName: event.toolName,
    input: event.input,
    content: event.content,
    isError: event.isError,
  });
  if (!reducible || !DIAGNOSTIC_COMMAND.test(reducible.command)) return undefined;
  const { body, command } = reducible;
  const failed = event.isError || reducible.exitFailed === true;
  if (Buffer.byteLength(body, "utf8") < config.minBytes) return undefined;
  if (body.length > config.maxChars) {
    await journal("fallback", { reason: "source-over-max-chars", sourceChars: body.length, maxChars: config.maxChars });
    return undefined;
  }
  if (LIKELY_SECRET.test(body)) {
    await journal("fallback", { reason: "likely-secret" });
    return undefined;
  }

  const archive = await archiveBody(archiveRoot(config), body);
  await journal("candidate", {
    toolCallId: event.toolCallId,
    commandSha256: sha256(command),
    isError: failed,
    sourceSha256: archive.hash,
    sourceBytes: archive.bytes,
    sourceLines: archive.lines,
    sourcePath: archive.path,
  });

  let provider;
  try {
    provider = await callReducer(ctx, config, command, failed, archive, body, signal);
  } catch (error) {
    const name = errorName(error) ?? (error instanceof ReducerModelUnavailableError ? "ReducerModelUnavailableError" : undefined);
    await journal("fallback", {
      toolCallId: event.toolCallId,
      sourceSha256: archive.hash,
      reason:
        name === "AbortError"
          ? "model-call-timeout"
          : name === "ReducerModelUnavailableError"
            ? "reducer-model-unavailable"
            : "model-call-exception",
    });
    return undefined;
  }

  await journal("provider_response", {
    toolCallId: event.toolCallId,
    sourceSha256: archive.hash,
    provider: provider.provider,
    model: provider.model,
    stopReason: provider.stopReason,
    errorMessage: provider.errorMessage,
    usage: provider.usage,
  });
  if (!provider.ok) {
    await journal("fallback", {
      toolCallId: event.toolCallId,
      sourceSha256: archive.hash,
      reason: "model-response-error",
      stopReason: provider.stopReason,
      errorMessage: provider.errorMessage,
    });
    return undefined;
  }

  const checked = validateReceipt(provider.outputText, archive, body, failed);
  if (!checked.ok) {
    await journal("fallback", {
      toolCallId: event.toolCallId,
      sourceSha256: archive.hash,
      reason: checked.reason,
      usage: provider.usage,
    });
    return undefined;
  }
  const receipt = receiptText(command, archive, checked.value, provider);
  const receiptBytes = Buffer.byteLength(receipt, "utf8");
  if (receiptBytes >= archive.bytes) {
    await journal("fallback", {
      toolCallId: event.toolCallId,
      sourceSha256: archive.hash,
      reason: "receipt-not-smaller",
      receiptBytes,
      sourceBytes: archive.bytes,
      usage: provider.usage,
    });
    return undefined;
  }
  await journal("applied", {
    toolCallId: event.toolCallId,
    commandSha256: sha256(command),
    sourceSha256: archive.hash,
    sourceBytes: archive.bytes,
    receiptSha256: sha256(receipt),
    receiptBytes,
    evidenceCount: checked.value.evidence.length,
    uncertain: checked.value.uncertain,
    usage: provider.usage,
  });
  void REDUCER_RECEIPT_SCHEMA;
  return { content: reducible.projectReceipt(receipt) };
}

export function apply(ctx: Context, config: Partial<Config> | PluginConfig = {}): void {
  const reducerModel = (): string => configValue(config.reducerModel as ConfigSlot<string>, DEFAULT_REDUCER_MODEL).trim() || DEFAULT_REDUCER_MODEL;
  const reducerProvider = (): string => configValue(config.reducerProvider as ConfigSlot<string>, DEFAULT_REDUCER_PROVIDER).trim() || DEFAULT_REDUCER_PROVIDER;
  const minBytes = (): number => configValue(config.minBytes as ConfigSlot<number>, DEFAULT_MIN_BYTES);
  const timeoutMs = (): number => configValue(config.timeoutMs as ConfigSlot<number>, DEFAULT_TIMEOUT_MS);
  const states = new Map<string, Journal>();

  ctx.on("tools/post-execute", async (exec, result, next) => {
    const decision = await next();
    if (exec.parent !== undefined) return decision;
    const isError = result.isError || decision.kind === "block";
    const content = decision.kind === "block" ? decision.feedback : decision.content ?? result.content;
    if (exec.agent === undefined) return decision;
    const sessionId = exec.agent.session.id;
    let root: string;
    try {
      root = reducerRoot(sessionId);
    } catch {
      return decision;
    }
    const options: ReducerConfigOptions = {
      reducerModel: reducerModel(),
      reducerProvider: reducerProvider(),
      minBytes: minBytes(),
      timeoutMs: timeoutMs(),
    };
    const reducerConfig: ReducerConfig = loadReducerConfig(root, options);
    let journal = states.get(root);
    if (journal === undefined) {
      journal = createJournal(reducerConfig);
      states.set(root, journal);
    }
    let reduced;
    try {
      reduced = await reduceToolResult(ctx, journal, reducerConfig, {
        toolName: exec.name,
        toolCallId: exec.callId,
        input: exec.arguments,
        content,
        isError,
        ...(result.isError ? {} : { value: (result as { value?: unknown }).value }),
      }, exec.signal);
    } catch {
      return decision;
    }
    if (reduced === undefined) return decision;
    if (decision.kind === "block") {
      return {
        kind: "block",
        feedback: reduced.content,
        ...(decision.info === undefined ? {} : { info: decision.info }),
      };
    }
    return { kind: "accept", content: reduced.content };
  });
}

export type { ArchiveObject } from "./archive.js";
export {
  DIAGNOSTIC_COMMAND,
  loadReducerConfig,
  REDUCER_EVENT_SCHEMA,
  REDUCER_EVENT_TYPE,
  REDUCER_RECEIPT_PREFIX,
  REDUCER_RECEIPT_SCHEMA,
  type ReducerConfig,
  type ReducerConfigOptions,
} from "./config.js";
export { validateReceipt } from "./receipt.js";
