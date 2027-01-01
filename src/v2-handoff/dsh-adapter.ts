/*
 * dsh adaptations for SoL-Pi v2: convert the event-sourced Session log to the
 * Pi-shaped view the pure controller reasons over, and resolve model metadata
 * from ctx.llm where dsh exposes it.
 */
import type { ContentBlock, Message } from "@deepseek-ai/dsh-llm";
import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import type { ModelRecord, ModelRegistryLike } from "./summarizer.js";
import { DSH_EVENT_TYPE as BASH_YIELD_EVENT } from "../v2-bash-yield/jobs.js";

export const V2_EVENT = "sol-pi/v2";
export const V2_RETRY_EVENT = "sol-pi/v2-retry";

export interface KnownModel {
  readonly provider?: string;
  readonly id: string;
  readonly name: string;
  readonly api: string;
  readonly contextWindow: number;
  readonly input: readonly string[];
  readonly cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export const KNOWN_MODELS: Record<string, Omit<KnownModel, "provider">> = {
  "gpt-6.1-sol": {
    id: "gpt-6.1-sol",
    name: "GPT-6.1 Sol",
    api: "openai-responses",
    contextWindow: 272_000,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
  },
  "gpt-6.2-sol": {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    api: "openai-responses",
    contextWindow: 272_000,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
  },
  "gpt-6-luna": {
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    api: "openai-responses",
    contextWindow: 272_000,
    input: ["text", "image"],
    cost: { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.2 },
  },
  "claude-opus-5-5": {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    api: "anthropic-messages",
    contextWindow: 1_000_000,
    input: ["text", "image"],
    cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  },
  "claude-haiku-5-5": {
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    api: "anthropic-messages",
    contextWindow: 200_000,
    input: ["text", "image"],
    cost: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
  },
};

export const PAIR_TARGET: Record<string, string> = {
  "gpt-6.1-sol": "gpt-6-luna",
  "gpt-6.2-sol": "gpt-6-luna",
  "claude-opus-5-5": "claude-haiku-5-5",
};

const finalSegment = (id: string): string => id.split("/").at(-1)!;

export function inferApi(provider: string, id: string): string {
  const p = `${provider}/${id}`.toLowerCase();
  if (p.includes("anthropic") || p.includes("claude")) return "anthropic-messages";
  if (p.includes("openai") || p.includes("gpt")) return "openai-responses";
  return provider;
}

export function modelRecordFor(
  provider: string,
  id: string,
  extra: Partial<ModelRecord> = {},
): ModelRecord {
  const known = KNOWN_MODELS[finalSegment(id)];
  return {
    provider,
    id,
    name: known?.name ?? id,
    type: "chat",
    api: inferApi(provider, id),
    ...(known
      ? {
          contextWindow: known.contextWindow,
          input: [...known.input],
          cost: { ...known.cost },
        }
      : {}),
    ...extra,
  };
}

export interface LlmCatalogLike {
  listProviders?(): readonly { id: string }[];
  listModels?(provider: string): Promise<readonly any[]> | readonly any[];
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<any>;
}

/** Synchronous model registry facade over dsh's async llm catalog plus known pair metadata. */
export class DshModelRegistry implements ModelRegistryLike {
  private readonly models = new Map<string, ModelRecord>();
  private readonly providers = new Set<string>();
  private refreshed = false;

  ensure(model: ModelRecord): void {
    const key = `${model.provider}/${model.id}`;
    const existing = this.models.get(key);
    this.models.set(key, existing ? { ...model, ...existing, ...stripUndefined(model) } : model);
  }

  ensurePairFor(model: ModelRecord): void {
    const target = PAIR_TARGET[finalSegment(model.id)];
    if (!target) return;
    const key = `${model.provider}/${target}`;
    if (!this.models.has(key)) this.models.set(key, modelRecordFor(model.provider, target));
  }

  registerKnown(provider: string, id: string, extra: Partial<ModelRecord> = {}): ModelRecord {
    const key = `${provider}/${id}`;
    const existing = this.models.get(key);
    const record = existing
      ? { ...existing, ...stripUndefined(extra) }
      : modelRecordFor(provider, id, extra);
    this.models.set(key, record);
    return record;
  }

  find(provider: string, id: string): ModelRecord | undefined {
    return this.models.get(`${provider}/${id}`) ?? undefined;
  }

  getAvailable(): readonly ModelRecord[] {
    return [...this.models.values()];
  }

  hasConfiguredAuth(model: ModelRecord): boolean {
    if (!this.refreshed) return true;
    return this.providers.size === 0 || this.providers.has(model.provider);
  }

  async refresh(llm: LlmCatalogLike | undefined): Promise<void> {
    if (!llm || typeof llm.listProviders !== "function") return;
    try {
      const providers = llm.listProviders() ?? [];
      for (const provider of providers) {
        this.providers.add(provider.id);
        if (typeof llm.listModels !== "function") continue;
        const listed = await llm.listModels(provider.id);
        for (const model of listed ?? []) {
          let extra: Partial<ModelRecord> = {
            ...(typeof model.name === "string" ? { name: model.name } : {}),
            ...(Array.isArray(model.inputModalities) ? { input: [...model.inputModalities] } : {}),
          };
          if (typeof llm.resolveModelInfo === "function") {
            try {
              const info = await llm.resolveModelInfo(provider.id, model.id);
              if (info?.context?.contextWindow)
                extra = { ...extra, contextWindow: info.context.contextWindow };
              if (Array.isArray(info?.inputModalities))
                extra = { ...extra, input: [...info.inputModalities] };
            } catch {
              // metadata is advisory
            }
          }
          this.registerKnown(provider.id, model.id, extra);
        }
      }
      this.refreshed = true;
    } catch {
      // fail open: keep any synthesized records
    }
  }
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}

function toolResultIsError(data: any): boolean {
  const msg = data?.message;
  if (msg?.isError === true) return true;
  const value = data?.value ?? msg?.value ?? data;
  if (value?.timedOut === true || value?.aborted === true) return true;
  const exitCode = value?.exitCode;
  if (exitCode === undefined || exitCode === null || exitCode === "") return false;
  const code = Number(exitCode);
  return Number.isFinite(code) && code !== 0;
}

function toolCallArguments(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? {};
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

export function piBlockFromDsh(block: ContentBlock): any {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "reasoning") return { type: "thinking", thinking: block.text };
  if (block.type === "tool-call")
    return {
      type: "toolCall",
      id: block.id,
      name: block.name,
      arguments: toolCallArguments(block.arguments),
    };
  if (block.type === "image") return { ...block };
  return { ...block };
}

export function piContentFromDsh(content: readonly ContentBlock[]): any[] {
  return content.map(piBlockFromDsh);
}

export function usageFromDsh(usage: any): any {
  if (!usage || typeof usage !== "object") return undefined;
  const out: any = {
    input: usage.inputTokens ?? usage.input ?? 0,
    output: usage.outputTokens ?? usage.output ?? 0,
    cacheRead: usage.cacheReadTokens ?? usage.cacheRead ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? usage.cacheWrite ?? 0,
  };
  if (usage.cost !== undefined) out.cost = usage.cost;
  if (usage.totalTokens !== undefined) out.totalTokens = usage.totalTokens;
  return out;
}

export interface PiViewContext {
  readonly entries: any[];
  readonly bySeq: Map<number, SessionEvent>;
  readonly toolNames: Map<string, string>;
}

export function piEntriesFromSession(session: Session): any[] {
  const events =
    typeof (session as any).snapshotEvents === "function"
      ? (session as any).snapshotEvents()
      : (session as any).events ?? [];
  const toolNames = new Map<string, string>();
  for (const event of events) {
    if (event.type === "tool/call" && event.data?.callId)
      toolNames.set(String(event.data.callId), String(event.data.name ?? "tool"));
  }
  const entries: any[] = [];
  for (const event of events) {
    const id = String(event.seq);
    switch (event.type) {
      case "user/message":
        entries.push({
          type: "message",
          id,
          seq: event.seq,
          message: {
            role: "user",
            id: event.data?.id,
            timestamp: event.time,
            content: piContentFromDsh(event.data?.content ?? []),
          },
        });
        break;
      case "assistant/message": {
        const msg = event.data?.message;
        if (!msg) break;
        const content = piContentFromDsh(msg.content ?? []);
        entries.push({
          type: "message",
          id,
          seq: event.seq,
          message: {
            role: "assistant",
            id: msg.id,
            provider: msg.source?.provider,
            model: msg.source?.model,
            timestamp: event.time,
            content,
            usage: usageFromDsh(event.data?.usage),
            stopReason: event.data?.interrupted
              ? "aborted"
              : content.some((b: any) => b.type === "toolCall")
                ? "toolUse"
                : "stop",
          },
        });
        break;
      }
      case "tool/result": {
        const msg = event.data?.message;
        if (!msg) break;
        const callId = String(msg.toolCallId ?? msg.source?.callId ?? "");
        entries.push({
          type: "message",
          id,
          seq: event.seq,
          message: {
            role: "toolResult",
            id: msg.id,
            toolCallId: callId,
            toolName: toolNames.get(callId) ?? "tool",
            timestamp: event.time,
            content: piContentFromDsh(msg.content ?? []),
            isError: toolResultIsError(event.data),
          },
        });
        break;
      }
      case "developer/message": {
        const msg = event.data?.message;
        if (msg?.content?.length)
          entries.push({
            type: "message",
            id,
            seq: event.seq,
            message: {
              role: "custom",
              timestamp: event.time,
              content: piContentFromDsh(msg.content),
            },
          });
        break;
      }
      case "model/selection":
        entries.push({
          type: "model_change",
          id,
          seq: event.seq,
          provider: event.data?.provider,
          modelId: event.data?.model,
          ...(event.data?.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: event.data.reasoningEffort }),
        });
        break;
      case V2_EVENT:
        entries.push({
          type: "custom",
          customType: "sol-pi-v2",
          id,
          seq: event.seq,
          data: event.data,
        });
        break;
      case V2_RETRY_EVENT:
        entries.push({
          type: "custom",
          customType: "solpi-retry",
          id,
          seq: event.seq,
          data: event.data,
        });
        break;
      case BASH_YIELD_EVENT:
        entries.push({
          type: "custom",
          customType: "sol-pi-v2",
          id,
          seq: event.seq,
          data: event.data,
        });
        break;
      case "compaction/summary":
        entries.push({
          type: "compaction",
          id,
          seq: event.seq,
          summary: (event.data?.summary ?? [])
            .filter((b: any) => b.type === "text")
            .map((b: any) => b.text)
            .join("\n"),
          details: event.data?.details,
        });
        break;
      default:
        break;
    }
  }
  return entries;
}

export function surfaceEvents(session: Session): { event: SessionEvent; seq: number }[] {
  const events =
    typeof (session as any).snapshotEvents === "function"
      ? (session as any).snapshotEvents()
      : (session as any).events ?? [];
  const bySeq = new Map<number, SessionEvent>();
  for (const event of events) bySeq.set(event.seq, event);
  const nodes: readonly number[] =
    session.surface?.nodes ??
    events
      .filter((e: any) =>
        ["user/message", "assistant/message", "tool/result", "system/message", "developer/message"].includes(e.type),
      )
      .map((e: any) => e.seq);
  const out: { event: SessionEvent; seq: number }[] = [];
  for (const seq of nodes) {
    const event = bySeq.get(seq);
    if (event) out.push({ event, seq });
  }
  return out;
}

export function piSurfaceView(session: Session): {
  messages: any[];
  entries: { seq: number; event: SessionEvent; message: any }[];
} {
  const events =
    typeof (session as any).snapshotEvents === "function"
      ? (session as any).snapshotEvents()
      : (session as any).events ?? [];
  const toolNames = new Map<string, string>();
  for (const event of events)
    if (event.type === "tool/call" && event.data?.callId)
      toolNames.set(String(event.data.callId), String(event.data.name ?? "tool"));
  const entries: { seq: number; event: SessionEvent; message: any }[] = [];
  for (const { event, seq } of surfaceEvents(session)) {
    if (event.type === "system/message") continue;
    const converted = piEntriesFromEvent(event, toolNames);
    if (converted) entries.push({ seq, event, message: converted });
  }
  return { messages: entries.map((e) => e.message), entries };
}

function piEntriesFromEvent(event: SessionEvent, toolNames: Map<string, string>): any {
  switch (event.type) {
    case "user/message":
      return {
        role: "user",
        id: event.data?.id,
        timestamp: event.time,
        content: piContentFromDsh(event.data?.content ?? []),
      };
    case "assistant/message": {
      const msg = event.data?.message;
      if (!msg) return null;
      const content = piContentFromDsh(msg.content ?? []);
      return {
        role: "assistant",
        id: msg.id,
        provider: msg.source?.provider,
        model: msg.source?.model,
        timestamp: event.time,
        content,
        usage: usageFromDsh(event.data?.usage),
        stopReason: event.data?.interrupted
          ? "aborted"
          : content.some((b: any) => b.type === "toolCall")
            ? "toolUse"
            : "stop",
      };
    }
    case "tool/result": {
      const msg = event.data?.message;
      if (!msg) return null;
      const callId = String(msg.toolCallId ?? msg.source?.callId ?? "");
      return {
        role: "toolResult",
        id: msg.id,
        toolCallId: callId,
        toolName: toolNames.get(callId) ?? "tool",
        timestamp: event.time,
        content: piContentFromDsh(msg.content ?? []),
        isError: toolResultIsError(event.data),
      };
    }
    case "developer/message": {
      const msg = event.data?.message;
      if (!msg?.content?.length) return null;
      return {
        role: "custom",
        timestamp: event.time,
        content: piContentFromDsh(msg.content),
      };
    }
    default:
      return null;
  }
}

export function piEventContext(session: Session): {
  contextEntries: { sourceEntry: any; messages: any[] }[];
} {
  const view = piSurfaceView(session);
  return {
    contextEntries: view.entries.map((entry) => ({
      sourceEntry: { id: String(entry.seq), seq: entry.seq },
      messages: [entry.message],
    })),
  };
}

export function piTurnEndEvent(session: Session): any {
  return { outcome: "completed", entries: [], context: piEventContext(session) };
}
