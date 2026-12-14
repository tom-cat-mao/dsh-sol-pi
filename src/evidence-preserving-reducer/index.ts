import type { Context } from "@deepseek-ai/cordis";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";
import { defaultAgentDir, loadSolPiConfig } from "../config.js";
import { reducerRoot } from "../runtime-paths.js";
import { archiveBody, archiveRoot, type ArchiveObject } from "./archive.js";
import { reducibleToolResult } from "./candidate.js";
import {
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
  enabled?: boolean;
  projectConfig?: boolean;
  reducerModel?: string;
  reducerProvider?: string;
  minBytes?: number;
  timeoutMs?: number;
}

export const Config: z<Config> = z.object({
  enabled: z.boolean(),
  projectConfig: z.boolean().default(false),
  reducerModel: z.string(),
  reducerProvider: z.string(),
  minBytes: z.number().step(1).min(1),
  timeoutMs: z.number().step(1).min(1),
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

export function apply(ctx: Context, config: Config = {}): void {
  const agentDir = defaultAgentDir();
  const fileConfig = loadSolPiConfig(process.cwd(), agentDir, config.projectConfig === true);
  const enabled = config.enabled ?? fileConfig.evidencePreservingReducer;
  if (!enabled) return;
  const options: ReducerConfigOptions = {
    reducerModel: config.reducerModel ?? fileConfig.evidencePreservingReducerModel,
    reducerProvider: config.reducerProvider ?? fileConfig.evidencePreservingReducerProvider,
    ...(config.minBytes === undefined ? {} : { minBytes: config.minBytes }),
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
  };
  const states = new Map<string, { config: ReducerConfig; journal: Journal }>();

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
    let state = states.get(root);
    if (state === undefined) {
      const reducerConfig = loadReducerConfig(root, options);
      state = { config: reducerConfig, journal: createJournal(reducerConfig) };
      states.set(root, state);
    }
    let reduced;
    try {
      reduced = await reduceToolResult(ctx, state.journal, state.config, {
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
export default apply;
