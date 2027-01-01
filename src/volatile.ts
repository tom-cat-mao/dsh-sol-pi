import type { Volatile } from "@deepseek-ai/cordis";

export type ConfigSlot<T> = T | Volatile<T> | undefined;

export function configValue<T>(value: ConfigSlot<T>, fallback: T): T {
  if (value !== undefined && typeof value === "object" && value !== null && "get" in value) {
    const getter = (value as { get?: unknown }).get;
    if (typeof getter === "function") {
      const resolved = (getter as () => T).call(value);
      return resolved === undefined ? fallback : resolved;
    }
  }
  return value === undefined ? fallback : (value as T);
}
