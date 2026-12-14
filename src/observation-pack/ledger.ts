import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export type Ledger = (entry: Record<string, unknown>) => Promise<void>;

export function createLedger(path: string): Ledger {
  return async (entry) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await appendFile(
      path,
      `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  };
}
