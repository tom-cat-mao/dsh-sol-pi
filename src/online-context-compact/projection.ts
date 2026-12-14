import type { ContentBlock, Message } from "@deepseek-ai/dsh-llm";

export interface ProjectedEntry {
  readonly id: string;
  readonly messages: readonly Message[];
}

export function estimateTokensText(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

function contentText(content: readonly ContentBlock[]): string {
  let text = "";
  for (const block of content) {
    if (block.type === "text" || block.type === "reasoning") text += block.text;
    else if (block.type === "tool-call") text += `${block.name}${block.arguments}`;
  }
  return text;
}

export function estimateMessageTokens(message: Message): number {
  const payload = `${message.role}\n${contentText(message.content)}`;
  const toolCall = message.role === "tool" ? `\n${message.toolCallId}` : "";
  return estimateTokensText(`${payload}${toolCall}`) + 2;
}

function messageKey(message: Message): string {
  if (message.role === "tool") return `tool:${message.toolCallId}`;
  return `id:${message.id}`;
}

export function projectedEntryTokens(
  entries: readonly ProjectedEntry[],
  projected: readonly Message[],
): ReadonlyMap<string, number> {
  const sources = new Map<string, string[]>();
  for (const entry of entries) {
    for (const message of entry.messages) {
      if (message.role === "system") continue;
      const key = messageKey(message);
      const ids = sources.get(key) ?? [];
      ids.push(entry.id);
      sources.set(key, ids);
    }
  }
  const visible = new Map<string, number[]>();
  for (const message of projected) {
    const key = messageKey(message);
    const sizes = visible.get(key) ?? [];
    sizes.push(estimateMessageTokens(message));
    visible.set(key, sizes);
  }
  const tokens = new Map<string, number>();
  for (const [key, ids] of sources) {
    const sizes = visible.get(key);
    if (!sizes || sizes.length !== ids.length || (key.startsWith("tool:") && ids.length > 1)) continue;
    for (let index = 0; index < ids.length; index++) {
      const id = ids[index]!;
      tokens.set(id, (tokens.get(id) ?? 0) + sizes[index]!);
    }
  }
  return tokens;
}

export function estimateProjectedCompactionTokens(
  entries: readonly ProjectedEntry[],
  keepRecentTokens: number,
  projectedMessages?: readonly Message[],
): number {
  if (entries.length === 0) return 0;
  let kept = 0;
  let cut = entries.length;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    let entryTokens = 0;
    for (const message of entry.messages) {
      if (message.role !== "system") entryTokens += estimateMessageTokens(message);
    }
    if (kept > 0 && kept + entryTokens > keepRecentTokens) {
      cut = index + 1;
      break;
    }
    if (kept >= keepRecentTokens) {
      cut = index + 1;
      break;
    }
    kept += entryTokens;
    cut = index;
  }
  const prefix = entries.slice(0, cut);
  const removable = prefix.filter((entry) => entry.messages.some((message) => message.role !== "system"));
  if (removable.length === 0) return 0;
  const sizes = projectedMessages === undefined ? undefined : projectedEntryTokens(entries, projectedMessages);
  let total = 0;
  for (const entry of prefix) {
    if (entry.messages.every((message) => message.role === "system")) continue;
    total += sizes
      ? sizes.get(entry.id) ?? 0
      : entry.messages.reduce(
          (sum, message) => sum + (message.role === "system" ? 0 : estimateMessageTokens(message)),
          0,
        );
  }
  return total;
}
