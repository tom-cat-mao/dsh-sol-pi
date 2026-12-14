import { join } from "node:path";
import { resolveDshHome } from "./config.js";

const SAFE_SESSION_ID = /^[a-z0-9][a-z0-9._-]*$/iu;

export function runtimeRoot(sessionId: string, dshHome = resolveDshHome()): string {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    throw new Error("SoL-Pi requires a safe session id");
  }
  return join(dshHome, "sol-pi", sessionId);
}

export function observationRoot(sessionId: string, dshHome = resolveDshHome()): string {
  return join(runtimeRoot(sessionId, dshHome), "observation-pack");
}

export function reducerRoot(sessionId: string, dshHome = resolveDshHome()): string {
  return join(runtimeRoot(sessionId, dshHome), "evidence-preserving-reducer");
}

export function onlineCompactRoot(sessionId: string, dshHome = resolveDshHome()): string {
  return join(runtimeRoot(sessionId, dshHome), "online-context-compact");
}
