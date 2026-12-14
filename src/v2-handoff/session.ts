/*
 * Ported from SoL-Pi v2 (v2/pi/lib/session.js, commit 79550de), MIT.
 * Reconstruct only hand-offs recorded by this extension. A hand-off record without
 * its two models falls back to its target and to the model of the turn before it.
 */
import { isDeepStrictEqual } from "node:util";

export interface ModelRef {
  provider: string;
  id: string;
}

export const modelRef = (m: any): ModelRef | null => {
  if (m?.type === "model/selection" && m.data) {
    const provider = m.data.provider;
    const id = m.data.model;
    return provider && id ? { provider, id } : null;
  }
  const id =
    m?.type === "model_change"
      ? m.modelId
      : m?.role === "assistant"
        ? m.model
        : m?.id;
  return m?.provider && id ? { provider: m.provider, id } : null;
};

export function sameModel(a: any, b: any): boolean {
  const left = modelRef(a);
  const right = modelRef(b);
  return !!left && !!right && left.provider === right.provider && left.id === right.id;
}

export const entryKey = (e: any): any => e?.id ?? e?.seq ?? e;
const messageKey = (m: any): string => JSON.stringify([m.provider, m.model, m.timestamp]);
const route = (value: any): ModelRef | null => {
  const at = value?.indexOf?.("/") ?? -1;
  return at > 0 ? { provider: value.slice(0, at), id: value.slice(at + 1) } : null;
};

export function assistantEntryLookup(
  entries: readonly any[],
  projection: readonly { sourceEntry: any; messages: readonly any[] }[] | undefined,
): (m: any) => any {
  const byKey = new Map<string, { entry: any; message: any }[]>();
  function add(entry: any, message: any): void {
    if (message?.role !== "assistant") return;
    const key = messageKey(message);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key)!.push({ entry, message });
  }
  if (projection) {
    for (const { sourceEntry, messages } of projection)
      for (const m of messages) add(sourceEntry, m);
  } else {
    for (const e of entries) if (e.type === "message") add(e, e.message);
  }
  return (m: any) => {
    const candidates = byKey.get(messageKey(m));
    if (!candidates || candidates.length === 1) return candidates?.[0]?.entry;
    const direct = candidates.filter((c) => c.message === m);
    const matches = direct.length ? direct : candidates.filter((c) => isDeepStrictEqual(c.message, m));
    if (matches.length === 1) return matches[0]!.entry;
    return undefined;
  };
}

export interface HandoffSpan {
  id: any;
  strong: ModelRef;
  cheap: ModelRef;
  start: number;
  end: number | null;
  keys: Set<any>;
}

export interface HandoffTurn {
  span: HandoffSpan;
  key: any;
}

export interface HandoffScan {
  spans: HandoffSpan[];
  active: HandoffSpan | null;
  owned: Map<any, HandoffTurn>;
}

export function handoffsOf(entries: readonly any[]): HandoffScan {
  const spans: HandoffSpan[] = [];
  const owned = new Map<any, HandoffTurn>();
  const noteCounts = new Map<string, number>();
  let active: HandoffSpan | null = null;
  let lastAssistant: ModelRef | null = null;
  let selected: ModelRef | null = null;
  let previous: ModelRef | null = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const d = e?.data;
    if (e?.type === "model_change" || e?.type === "model/selection") {
      previous = selected;
      selected = modelRef(e);
      if (active && !sameModel(active.cheap, selected)) {
        active.end = i;
        active = null;
      }
    }
    const isV2Record =
      (e?.type === "custom" && e.customType === "sol-pi-v2") || e?.type === "sol-pi/v2";
    if (isV2Record && d?.mechanism === "momentum-switch") {
      if (active) {
        active.end = i;
        active = null;
      }
      if (d.reason === "handoff") {
        const cheap = modelRef(d.cheap ?? route(d.to));
        const strong = modelRef(d.strong ?? lastAssistant ?? previous);
        if (cheap && strong && !sameModel(cheap, strong)) {
          active = { id: entryKey(e), strong, cheap, start: i, end: null, keys: new Set() };
          spans.push(active);
        }
      }
    }
    if (e?.type === "message" && e.message?.role === "assistant") {
      const m = e.message;
      const key = `${m.model}@${m.timestamp}`;
      noteCounts.set(key, (noteCounts.get(key) ?? 0) + 1);
      if (active && sameModel(active.cheap, m)) {
        owned.set(entryKey(e), { span: active, key });
      } else if (active) {
        active.end = i;
        active = null;
      }
      lastAssistant = modelRef(m);
    }
  }
  for (const [id, turn] of owned) {
    if ((noteCounts.get(turn.key) ?? 0) > 1 && typeof id === "string") turn.key = id;
    turn.span.keys.add(turn.key);
  }
  return { spans, active, owned };
}
