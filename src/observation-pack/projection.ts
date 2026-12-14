import { freezeMessage, type Message } from "@deepseek-ai/dsh-llm";
import type { SessionMessageProjection, SessionSeq } from "@deepseek-ai/dsh-session";
import {
  countLines,
  estimateTokens,
  hash,
  isObservationId,
  isPureTextResult,
  messageText,
  observationId,
  placeholderFor,
  type Observation,
} from "./observation.js";

export interface ObservationPackTarget {
  readonly seq: SessionSeq;
  readonly id: string;
  readonly contentHash: string;
  readonly toolName: string;
  readonly bytes: number;
  readonly lines: number;
  readonly tokens: number;
  readonly fullSends: number;
}

declare module "@deepseek-ai/dsh-session/types" {
  interface SessionEventMap {
    /**
     * Replace archived pure-text tool results with exact deterministic placeholders.
     * Targets name unique current tool/result surface nodes and carry the complete
     * archive identity needed to recompute the placeholder during replay.
     * @messageProjection
     */
    "sol-pi/observation-pack": { targets: ObservationPackTarget[] };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIndex(value: unknown): value is SessionSeq {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

const TARGET_KEYS = new Set([
  "seq",
  "id",
  "contentHash",
  "toolName",
  "bytes",
  "lines",
  "tokens",
  "fullSends",
]);

export const observationPackProjection: SessionMessageProjection<"sol-pi/observation-pack"> = {
  type: "sol-pi/observation-pack",
  project(event, context) {
    const data: unknown = event.data;
    if (
      !isRecord(data) ||
      Object.keys(data).length !== 1 ||
      !Array.isArray(data.targets) ||
      data.targets.length === 0
    ) {
      throw new Error("sol-pi/observation-pack: data must contain a nonempty targets array");
    }
    const messages = new Map<SessionSeq, Message>();
    const nodes = new Set(context.nodes);
    for (const rawTarget of data.targets as unknown[]) {
      if (
        !isRecord(rawTarget) ||
        Object.keys(rawTarget).length !== TARGET_KEYS.size ||
        Object.keys(rawTarget).some((key) => !TARGET_KEYS.has(key)) ||
        !isIndex(rawTarget.seq) ||
        typeof rawTarget.id !== "string" ||
        !isObservationId(rawTarget.id) ||
        typeof rawTarget.contentHash !== "string" ||
        !/^[a-f0-9]{64}$/u.test(rawTarget.contentHash) ||
        typeof rawTarget.toolName !== "string" ||
        rawTarget.toolName.length === 0 ||
        !isIndex(rawTarget.bytes) ||
        !isIndex(rawTarget.lines) ||
        !isIndex(rawTarget.tokens) ||
        !positiveInteger(rawTarget.fullSends)
      ) {
        throw new Error("sol-pi/observation-pack: invalid target");
      }
      const seq = rawTarget.seq;
      if (messages.has(seq)) throw new Error(`sol-pi/observation-pack: duplicate target seq ${seq}`);
      if (!nodes.has(seq)) throw new Error(`sol-pi/observation-pack: target seq ${seq} is not a current surface node`);
      const source = context.events[seq - context.baseSeq];
      if (source?.type !== "tool/result") {
        throw new Error(`sol-pi/observation-pack: target seq ${seq} must be a tool/result`);
      }
      const message = context.messages.get(seq) ?? source.data.message;
      if (!isPureTextResult(message)) {
        throw new Error(`sol-pi/observation-pack: target seq ${seq} is not a pure-text successful tool result`);
      }
      const text = messageText(message);
      if (hash(text) !== rawTarget.contentHash) {
        throw new Error(`sol-pi/observation-pack: content hash mismatch at seq ${seq}`);
      }
      if (message.toolCallId !== source.data.message.toolCallId) {
        throw new Error(`sol-pi/observation-pack: tool call identity mismatch at seq ${seq}`);
      }
      if (observationId(rawTarget.toolName, message.toolCallId, rawTarget.contentHash) !== rawTarget.id) {
        throw new Error(`sol-pi/observation-pack: observation id mismatch at seq ${seq}`);
      }
      const bytes = Buffer.byteLength(text, "utf8");
      if (rawTarget.bytes !== bytes || rawTarget.lines !== countLines(text) || rawTarget.tokens !== estimateTokens(text)) {
        throw new Error(`sol-pi/observation-pack: observation size mismatch at seq ${seq}`);
      }
      const observation: Observation = {
        id: rawTarget.id,
        contentHash: rawTarget.contentHash,
        filePath: "",
        toolName: rawTarget.toolName,
        text,
        bytes,
        lines: rawTarget.lines,
        tokens: rawTarget.tokens,
      };
      const placeholder = placeholderFor(observation, rawTarget.fullSends);
      messages.set(
        seq,
        freezeMessage({
          ...message,
          content: [{ type: "text", text: placeholder }],
        }),
      );
    }
    return messages;
  },
};
