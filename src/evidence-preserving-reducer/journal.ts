import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { REDUCER_EVENT_SCHEMA, REDUCER_EVENT_TYPE, type ReducerConfig } from "./config.js";

export type Journal = (kind: string, data?: object) => Promise<void>;

export function createJournal(config: ReducerConfig): Journal {
  const path = join(config.storeRoot, "journal.jsonl");
  return async (kind, data = {}) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const record = {
      timestamp: new Date().toISOString(),
      type: REDUCER_EVENT_TYPE,
      schema: REDUCER_EVENT_SCHEMA,
      runId: config.runId,
      kind,
      ...data,
    };
    await appendFile(path, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  };
}
