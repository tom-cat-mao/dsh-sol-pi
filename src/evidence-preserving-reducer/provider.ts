import type { Context } from "@deepseek-ai/cordis";
import type { ContentBlock, GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import type { ArchiveObject } from "./archive.js";
import type { ReducerConfig } from "./config.js";
import { reducerInput, reducerInstructions } from "./receipt.js";

export interface NormalizedUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly totalTokens: number;
}

export interface ProviderResult {
  readonly errorMessage: string | undefined;
  readonly model: string;
  readonly ok: boolean;
  readonly outputText: string;
  readonly provider: string;
  readonly stopReason: "stop" | "length" | "error" | "aborted";
  readonly usage: NormalizedUsage;
}

export class ReducerModelUnavailableError extends Error {
  override readonly name = "ReducerModelUnavailableError";
}

interface LlmStreamService {
  listProviders?(): readonly { id: string }[];
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}

function operationSignal(parent: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const relayAbort = () => controller.abort(parent?.reason);
  if (parent?.aborted) relayAbort();
  else parent?.addEventListener("abort", relayAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException("Reducer model call timed out", "AbortError")),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", relayAbort);
    },
  };
}

function resolveLlm(ctx: Context): LlmStreamService {
  const candidate = ctx as unknown as { get?: (name: string) => unknown; llm?: unknown };
  const llm = typeof candidate.get === "function" ? candidate.get("llm") : candidate.llm;
  return llm as LlmStreamService;
}

export async function callReducer(
  ctx: Context,
  config: ReducerConfig,
  command: string,
  isError: boolean,
  archive: ArchiveObject,
  body: string,
  parentSignal?: AbortSignal,
): Promise<ProviderResult> {
  const llm = resolveLlm(ctx);
  if (llm === undefined || typeof llm.stream !== "function") {
    throw new ReducerModelUnavailableError(
      `Reducer model is unavailable: ${config.reducerProvider}/${config.reducerModel}`,
    );
  }
  if (typeof llm.listProviders === "function") {
    const providers = llm.listProviders();
    if (!providers.some((provider) => provider.id === config.reducerProvider)) {
      throw new ReducerModelUnavailableError(
        `Reducer model is unavailable: ${config.reducerProvider}/${config.reducerModel}`,
      );
    }
  }
  const operation = operationSignal(parentSignal, config.timeoutMs);
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let totalTokens = 0;
  const blocks = new Map<number, string>();
  const deltas = new Map<number, string>();
  let stopReason: ProviderResult["stopReason"] = "stop";
  let errorMessage: string | undefined;
  try {
    const options: GenerateOptions = {
      provider: config.reducerProvider,
      model: config.reducerModel,
      system: reducerInstructions(),
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: reducerInput(command, isError, archive, body) }],
        },
      ],
      maxTokens: config.maxOutputTokens,
      signal: operation.signal,
    };
    for await (const chunk of llm.stream(options)) {
      if (chunk.type === "text-delta") {
        deltas.set(chunk.index, (deltas.get(chunk.index) ?? "") + chunk.text);
      } else if (chunk.type === "block-end") {
        if (chunk.block.type === "text") blocks.set(chunk.index, (chunk.block as ContentBlock & { text: string }).text);
      } else if (chunk.type === "usage") {
        input = chunk.usage.inputTokens ?? 0;
        output = chunk.usage.outputTokens ?? 0;
        cacheRead = chunk.usage.cacheReadTokens ?? 0;
        cacheWrite = chunk.usage.cacheWriteTokens ?? 0;
        totalTokens = chunk.usage.totalTokens ?? input + output + cacheRead + cacheWrite;
      } else if (chunk.type === "finish") {
        if (chunk.reason.kind === "stop" || chunk.reason.kind === "tool-calls") stopReason = "stop";
        else if (chunk.reason.kind === "max-tokens") stopReason = "length";
        else if (chunk.reason.kind === "aborted") {
          stopReason = "aborted";
          errorMessage = chunk.reason.failure.message;
        } else if (chunk.reason.kind === "error") {
          stopReason = "error";
          errorMessage = chunk.reason.failure.message;
        }
      }
    }
    const indices = new Set([...blocks.keys(), ...deltas.keys()]);
    const outputText = [...indices]
      .sort((left, right) => left - right)
      .map((index) => blocks.get(index) ?? deltas.get(index) ?? "")
      .join("");
    return {
      errorMessage,
      model: config.reducerModel,
      ok: stopReason === "stop" || stopReason === "length",
      outputText,
      provider: config.reducerProvider,
      stopReason,
      usage: { input, output, cacheRead, cacheWrite, totalTokens },
    };
  } finally {
    operation.cleanup();
  }
}
