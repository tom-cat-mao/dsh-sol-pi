import type { Context, Volatile } from "@deepseek-ai/cordis";
import { join } from "node:path";
import { KNOWN_SESSION_EVENT_TYPES, type Session } from "@deepseek-ai/dsh-session";
import { defineTool, ToolArgsError, ToolContextUnavailableError } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import { configValue, type ConfigSlot } from "../volatile.js";
import { observationRoot, runtimeRoot } from "../runtime-paths.js";
import { createLedger, type Ledger } from "./ledger.js";
import {
  countLines,
  createObservation,
  ensureStored,
  estimateTokens,
  FULL_SENDS,
  isObservationId,
  isPureTextResult,
  messageText,
  observationPath,
  placeholderFor,
  readRecallChunk,
  THRESHOLD_BYTES,
  type Observation,
  type RecallChunk,
} from "./observation.js";
import { observationPackProjection, type ObservationPackTarget } from "./projection.js";

export const name = "sol-pi-observation-pack";
export const inject = ["tools", "sessions"];

const RECALL_MAX_BYTES = 16 * 1024;
const RECALL_MAX_LINES = 400;
const RECALL_HEADER_RESERVE_BYTES = 512;
const RECALL_HEADER_LINES = 2;
const RECALL_LIMITS = {
  maxBytes: RECALL_MAX_BYTES - RECALL_HEADER_RESERVE_BYTES,
  maxLines: RECALL_MAX_LINES - RECALL_HEADER_LINES,
};

export interface Config {
  thresholdBytes: number;
  fullSends: number;
}

export interface PluginConfig {
  thresholdBytes: Volatile<Config["thresholdBytes"]>;
  fullSends: Volatile<Config["fullSends"]>;
}

export const Config: z<Partial<Config>, PluginConfig> = z.object({
  thresholdBytes: z.number().step(1).min(1).max(100_000_000).default(THRESHOLD_BYTES)
    .description("Minimum UTF-8 byte size of a pure-text tool result before Observation Pack archives it.")
    .volatile(),
  fullSends: z.number().step(1).min(1).max(1000).default(FULL_SENDS)
    .description("Number of full provider requests that still receive the original result before replacing it with a handle.")
    .volatile(),
});

interface Logger {
  warn(message: string): void;
}

function logger(ctx: Context): Logger | undefined {
  const candidate = (ctx as unknown as { logger?: Logger }).logger;
  return candidate;
}

export interface packSessionOptions {
  readonly thresholdBytes?: number;
  readonly fullSends?: number;
  readonly dshHome?: string;
  readonly sentCounts?: Map<string, number>;
}

export async function packSession(
  session: Session,
  options: packSessionOptions = {},
): Promise<ObservationPackTarget[]> {
  const thresholdBytes = options.thresholdBytes ?? THRESHOLD_BYTES;
  const fullSends = options.fullSends ?? FULL_SENDS;
  const sentCounts = options.sentCounts ?? new Map<string, number>();
  const root = runtimeRoot(session.id, options.dshHome);
  const ledger = createLedger(join(observationRoot(session.id, options.dshHome), "ledger.jsonl"));

  const events = session.snapshotEvents();
  const eventBySeq = new Map(events.map((event) => [event.seq, event]));
  const toolNames = new Map<string, string>();
  for (const event of events) {
    if (event.type === "tool/call") toolNames.set(event.data.callId, event.data.name);
  }
  const targeted = new Set<number>();
  for (const event of events) {
    if (event.type === "sol-pi/observation-pack") {
      for (const target of event.data.targets) targeted.add(target.seq);
    }
  }

  const targets: ObservationPackTarget[] = [];
  for (const seq of session.surface.nodes) {
    if (targeted.has(seq)) continue;
    const event = eventBySeq.get(seq);
    if (event?.type !== "tool/result") continue;
    const message = event.data.message;
    if (!isPureTextResult(message)) continue;
    const text = messageText(message);
    const toolName = toolNames.get(message.toolCallId) ?? "tool";
    const observation = createObservation(
      { toolName, toolCallId: message.toolCallId, text },
      root,
      thresholdBytes,
    );
    if (observation === undefined) continue;
    const assistantAfter = events.filter(
      (candidate) => candidate.type === "assistant/message" && candidate.seq > seq,
    ).length;
    const key = `${root}\0${observation.id}`;
    const previousSends = sentCounts.get(key) ?? assistantAfter;
    if (previousSends < fullSends) {
      await ensureStored(observation);
      if ((sentCounts.get(key) ?? -1) < previousSends + 1) {
        await ledger({
          event: "full",
          id: observation.id,
          request: assistantAfter + 1,
          tool: observation.toolName,
          originalBytes: observation.bytes,
          originalLines: observation.lines,
          originalTokens: observation.tokens,
          contentHash: observation.contentHash,
        });
        sentCounts.set(key, previousSends + 1);
      }
      continue;
    }
    await ensureStored(observation);
    targets.push({
      seq,
      id: observation.id,
      contentHash: observation.contentHash,
      toolName: observation.toolName,
      bytes: observation.bytes,
      lines: observation.lines,
      tokens: observation.tokens,
      fullSends,
    });
    const placeholder = placeholderFor(observation, fullSends);
    const placeholderTokens = estimateTokens(placeholder);
    await ledger({
      event: "placeholder",
      id: observation.id,
      request: assistantAfter + 1,
      sendNumber: previousSends + 1,
      tool: observation.toolName,
      originalBytes: observation.bytes,
      originalLines: observation.lines,
      originalTokens: observation.tokens,
      placeholderBytes: Buffer.byteLength(placeholder, "utf8"),
      placeholderTokens,
      removedTokens: Math.max(0, observation.tokens - placeholderTokens),
    });
    sentCounts.set(key, previousSends + 1);
  }

  if (targets.length > 0) {
    session.append("sol-pi/observation-pack", { targets });
  }
  return targets;
}

export function apply(ctx: Context, config: Partial<Config> | PluginConfig = {}): void {
  const thresholdBytes = (): number => configValue(config.thresholdBytes as ConfigSlot<number>, THRESHOLD_BYTES);
  const fullSends = (): number => configValue(config.fullSends as ConfigSlot<number>, FULL_SENDS);
  const sentCounts = new Map<string, number>();
  const ledgers = new Map<string, Ledger>();
  const ledgerFor = (sessionId: string): Ledger => {
    const key = observationRoot(sessionId);
    let ledger = ledgers.get(key);
    if (ledger === undefined) {
      ledger = createLedger(join(key, "ledger.jsonl"));
      ledgers.set(key, ledger);
    }
    return ledger;
  };

  if (!KNOWN_SESSION_EVENT_TYPES.has("sol-pi/observation-pack")) {
    (KNOWN_SESSION_EVENT_TYPES as unknown as Set<string>).add("sol-pi/observation-pack");
  }
  ctx.sessions.registerMessageProjection(observationPackProjection);

  ctx.tools.register(defineTool({
    name: "obs_recall",
    host: "independent",
    description: "Read a stored large tool result by observation id and byte offset.",
    parameters: {
      id: { type: "string", required: true, description: "Observation id from a placeholder" },
      offset: { type: "integer", description: "Byte offset, default 0" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", required: true },
          offset: { type: "integer", required: true },
          bytes: { type: "integer", required: true },
          lines: { type: "integer", required: true },
          nextOffset: { type: "integer", required: true },
          eof: { type: "boolean", required: true },
          content: { type: "string", required: true },
        },
      },
      render: (_args, value) => [{ type: "text", text: value.content }],
    },
    async execute(params, exec) {
      if (!isObservationId(params.id)) throw new ToolArgsError([`Unknown observation id: ${params.id}`]);
      const offset = params.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new ToolArgsError(["offset must be a non-negative integer"]);
      }
      if (exec.agent === undefined) {
        throw new ToolContextUnavailableError("obs_recall requires an active agent session");
      }
      const sessionId = exec.agent.session.id;
      let chunk: RecallChunk;
      try {
        chunk = await readRecallChunk(
          observationPath(runtimeRoot(sessionId), params.id),
          offset,
          RECALL_LIMITS,
        );
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          throw new ToolArgsError([`Unknown observation id: ${params.id}`]);
        }
        throw error;
      }
      const header = [
        `[obs_recall id=${params.id} offset=${offset} next_offset=${chunk.nextOffset} eof=${chunk.eof}]`,
        `[chunk_bytes=${chunk.bytes} chunk_lines=${chunk.lines}; use next_offset to continue]`,
      ].join("\n");
      const content = `${header}\n${chunk.text}`;
      if (Buffer.byteLength(content, "utf8") > RECALL_MAX_BYTES || countLines(content) > RECALL_MAX_LINES) {
        throw new Error("Recall output exceeded its hard limit");
      }
      await ledgerFor(sessionId)({
        event: "recall",
        id: params.id,
        offset,
        bytes: chunk.bytes,
        lines: chunk.lines,
        nextOffset: chunk.nextOffset,
        eof: chunk.eof,
      });
      return {
        id: params.id,
        offset,
        bytes: chunk.bytes,
        lines: chunk.lines,
        nextOffset: chunk.nextOffset,
        eof: chunk.eof,
        content,
      };
    },
  }));

  ctx.on("agent/pre-step", async (payload, next) => {
    if (!payload.signal?.aborted) {
      try {
        await packSession(payload.agent.session, {
          thresholdBytes: thresholdBytes(),
          fullSends: fullSends(),
          sentCounts,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        (logger(ctx) ?? console).warn(`[observationpack] fail-open for tool result: ${reason}`);
      }
    }
    return next();
  });
}

export { createObservation, FULL_SENDS, type Observation, PLACEHOLDER_EXCERPT_BYTES, placeholderFor, THRESHOLD_BYTES } from "./observation.js";
export { observationPackProjection, type ObservationPackTarget } from "./projection.js";
