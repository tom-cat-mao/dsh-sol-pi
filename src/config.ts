import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_REDUCER_MODEL,
  DEFAULT_REDUCER_PROVIDER,
} from "./evidence-preserving-reducer/config.js";

export const DEFAULT_CACHE_WRITE_READ_RATIO = 12.5;
export const PROJECT_CONFIG_DIR = ".pi";

export interface SolPiConfig {
  readonly version: 1;
  readonly actionFusion: boolean;
  readonly observationPack: boolean;
  readonly evidencePreservingReducer: boolean;
  readonly evidencePreservingReducerModel: string;
  readonly evidencePreservingReducerProvider: string;
  readonly onlineContextCompact: boolean;
  readonly v2Handoff: boolean;
  readonly v2BashYield: boolean;
  readonly cacheWriteReadRatio: number;
}

export const DEFAULT_CONFIG: SolPiConfig = Object.freeze({
  version: 1,
  actionFusion: false,
  observationPack: false,
  evidencePreservingReducer: false,
  evidencePreservingReducerModel: DEFAULT_REDUCER_MODEL,
  evidencePreservingReducerProvider: DEFAULT_REDUCER_PROVIDER,
  onlineContextCompact: false,
  v2Handoff: false,
  v2BashYield: false,
  cacheWriteReadRatio: DEFAULT_CACHE_WRITE_READ_RATIO,
});

const FEATURE_KEYS = [
  "actionFusion",
  "observationPack",
  "evidencePreservingReducer",
  "onlineContextCompact",
  "v2Handoff",
  "v2BashYield",
] as const;
const STRING_KEYS = ["evidencePreservingReducerModel", "evidencePreservingReducerProvider"] as const;
const CONFIG_KEYS = new Set<string>(["version", ...FEATURE_KEYS, ...STRING_KEYS, "cacheWriteReadRatio"]);

export function resolveDshHome(env: Record<string, string | undefined> = process.env): string {
  const configured = env.DSH_HOME;
  if (configured !== undefined && configured.trim().length > 0) return configured;
  return join(homedir(), ".dsh");
}

export function defaultAgentDir(home = resolveDshHome()): string {
  return join(home, "agent");
}

export function legacyPiAgentDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env.PI_CODING_AGENT_DIR;
  if (configured !== undefined && configured.trim().length > 0) return configured;
  return join(homedir(), ".pi", "agent");
}

export function findConfigPath(
  cwd = process.cwd(),
  agentDir = defaultAgentDir(),
  allowProjectConfig = false,
  dshHome?: string,
): string | undefined {
  if (allowProjectConfig) {
    const projectPaths = [
      join(cwd, ".dsh", "sol-pi.json"),
      join(cwd, PROJECT_CONFIG_DIR, "sol-pi.json"),
    ];
    for (const projectPath of projectPaths) {
      if (existsSync(projectPath)) return projectPath;
    }
  }
  const agentPath = join(agentDir, "sol-pi.json");
  if (existsSync(agentPath)) return agentPath;
  const homePath = join(dshHome ?? resolveDshHome(), "sol-pi.json");
  if (homePath !== agentPath && existsSync(homePath)) return homePath;
  if (dshHome === undefined && process.env.DSH_HOME === undefined && agentDir === defaultAgentDir()) {
    const legacyPath = join(legacyPiAgentDir(), "sol-pi.json");
    if (existsSync(legacyPath)) return legacyPath;
  }
  return undefined;
}

export function loadSolPiConfig(
  cwd = process.cwd(),
  agentDir = defaultAgentDir(),
  allowProjectConfig = false,
  dshHome?: string,
): SolPiConfig {
  const path = findConfigPath(cwd, agentDir, allowProjectConfig, dshHome);
  if (!path) return DEFAULT_CONFIG;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read SoL-Pi config ${path}: ${reason}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`SoL-Pi config must be a JSON object: ${path}`);
  }

  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`Unknown SoL-Pi config key: ${key}`);
  }
  if (record.version !== 1) throw new Error(`SoL-Pi config version must be 1: ${path}`);

  for (const key of FEATURE_KEYS) {
    if (record[key] !== undefined && typeof record[key] !== "boolean") {
      throw new Error(`SoL-Pi config ${key} must be boolean: ${path}`);
    }
  }
  const cacheWriteReadRatio = Object.hasOwn(record, "cacheWriteReadRatio")
    ? record.cacheWriteReadRatio
    : DEFAULT_CACHE_WRITE_READ_RATIO;
  if (
    typeof cacheWriteReadRatio !== "number" ||
    !Number.isFinite(cacheWriteReadRatio) ||
    cacheWriteReadRatio < 0
  ) {
    throw new Error(`SoL-Pi config cacheWriteReadRatio must be a finite non-negative number: ${path}`);
  }
  const evidencePreservingReducerModel = stringConfigValue(
    record,
    "evidencePreservingReducerModel",
    DEFAULT_REDUCER_MODEL,
    path,
  );
  const evidencePreservingReducerProvider = stringConfigValue(
    record,
    "evidencePreservingReducerProvider",
    DEFAULT_REDUCER_PROVIDER,
    path,
  );

  return Object.freeze({
    ...DEFAULT_CONFIG,
    ...record,
    cacheWriteReadRatio,
    evidencePreservingReducerModel,
    evidencePreservingReducerProvider,
  }) as SolPiConfig;
}

function stringConfigValue(
  record: Record<string, unknown>,
  key: (typeof STRING_KEYS)[number],
  defaultValue: string,
  path: string,
): string {
  const value = Object.hasOwn(record, key) ? record[key] : defaultValue;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`SoL-Pi config ${key} must be a non-empty string: ${path}`);
  }
  return value.trim();
}

export function configFlag(
  explicit: boolean | undefined,
  key: (typeof FEATURE_KEYS)[number],
  cwd = process.cwd(),
  allowProjectConfig = false,
): boolean {
  if (explicit === true) return true;
  try {
    const loaded = loadSolPiConfig(cwd, defaultAgentDir(), allowProjectConfig);
    return loaded[key];
  } catch {
    return false;
  }
}

export function loadSolPiConfigSafe(cwd = process.cwd(), allowProjectConfig = false): SolPiConfig {
  return loadSolPiConfig(cwd, defaultAgentDir(), allowProjectConfig);
}

export { DEFAULT_REDUCER_MODEL, DEFAULT_REDUCER_PROVIDER };
