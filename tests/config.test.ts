import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  findConfigPath,
  loadSolPiConfig,
  PROJECT_CONFIG_DIR,
  resolveDshHome,
} from "../src/config.js";
import {
  DEFAULT_REDUCER_MODEL,
  DEFAULT_REDUCER_PROVIDER,
} from "../src/evidence-preserving-reducer/config.js";

const roots: string[] = [];

function fixture(): { agentDir: string; cwd: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "sol-pi-config-"));
  roots.push(root);
  const cwd = join(root, "project");
  const home = join(root, "dsh-home");
  const agentDir = join(home, "agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  return { agentDir, cwd, home };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("SoL-Pi config", () => {
  it("returns disabled defaults when neither config exists", () => {
    const { agentDir, cwd, home } = fixture();
    expect(findConfigPath(cwd, agentDir, true, home)).toBeUndefined();
    expect(loadSolPiConfig(cwd, agentDir, true, home)).toEqual(DEFAULT_CONFIG);
    expect(DEFAULT_CONFIG.cacheWriteReadRatio).toBe(12.5);
    expect(DEFAULT_CONFIG.evidencePreservingReducerProvider).toBe(DEFAULT_REDUCER_PROVIDER);
    expect(DEFAULT_CONFIG.evidencePreservingReducerModel).toBe(DEFAULT_REDUCER_MODEL);
  });

  it("loads the global config as a fallback", () => {
    const { agentDir, cwd, home } = fixture();
    const path = join(agentDir, "sol-pi.json");
    writeFileSync(path, JSON.stringify({ version: 1, observationPack: true, onlineContextCompact: true }));
    expect(findConfigPath(cwd, agentDir, true, home)).toBe(path);
    expect(loadSolPiConfig(cwd, agentDir, true, home)).toEqual({
      ...DEFAULT_CONFIG,
      observationPack: true,
      onlineContextCompact: true,
    });
  });

  it("loads $DSH_HOME/sol-pi.json when the agent directory has no config", () => {
    const { agentDir, cwd, home } = fixture();
    const path = join(home, "sol-pi.json");
    writeFileSync(path, JSON.stringify({ version: 1, actionFusion: true }));
    expect(findConfigPath(cwd, agentDir, true, home)).toBe(path);
    expect(loadSolPiConfig(cwd, agentDir, true, home).actionFusion).toBe(true);
  });

  it("uses the project config instead of merging the global config", () => {
    const { agentDir, cwd, home } = fixture();
    writeFileSync(join(agentDir, "sol-pi.json"), JSON.stringify({ version: 1, observationPack: true }));
    mkdirSync(join(cwd, PROJECT_CONFIG_DIR));
    const projectPath = join(cwd, PROJECT_CONFIG_DIR, "sol-pi.json");
    writeFileSync(projectPath, JSON.stringify({ version: 1, actionFusion: true }));

    expect(findConfigPath(cwd, agentDir, true, home)).toBe(projectPath);
    expect(loadSolPiConfig(cwd, agentDir, true, home)).toEqual({ ...DEFAULT_CONFIG, actionFusion: true });
  });

  it("ignores the project config when project config is not enabled", () => {
    const { agentDir, cwd, home } = fixture();
    writeFileSync(join(agentDir, "sol-pi.json"), JSON.stringify({ version: 1, observationPack: true }));
    mkdirSync(join(cwd, PROJECT_CONFIG_DIR));
    writeFileSync(join(cwd, PROJECT_CONFIG_DIR, "sol-pi.json"), JSON.stringify({ version: 1, actionFusion: true }));

    expect(loadSolPiConfig(cwd, agentDir, false, home)).toEqual({ ...DEFAULT_CONFIG, observationPack: true });
  });

  it("rejects unknown keys", () => {
    const { agentDir, cwd, home } = fixture();
    mkdirSync(join(cwd, PROJECT_CONFIG_DIR));
    writeFileSync(join(cwd, PROJECT_CONFIG_DIR, "sol-pi.json"), JSON.stringify({ version: 1, actionFussion: true }));
    expect(() => loadSolPiConfig(cwd, agentDir, true, home)).toThrow("Unknown SoL-Pi config key: actionFussion");
  });

  it("rejects non-boolean feature values", () => {
    const { agentDir, cwd, home } = fixture();
    mkdirSync(join(cwd, PROJECT_CONFIG_DIR));
    writeFileSync(join(cwd, PROJECT_CONFIG_DIR, "sol-pi.json"), JSON.stringify({ version: 1, actionFusion: "yes" }));
    expect(() => loadSolPiConfig(cwd, agentDir, true, home)).toThrow("SoL-Pi config actionFusion must be boolean");
  });

  it("rejects a non-boolean Online Context Compact value", () => {
    const { agentDir, cwd, home } = fixture();
    mkdirSync(join(cwd, PROJECT_CONFIG_DIR));
    writeFileSync(join(cwd, PROJECT_CONFIG_DIR, "sol-pi.json"), JSON.stringify({ version: 1, onlineContextCompact: "yes" }));
    expect(() => loadSolPiConfig(cwd, agentDir, true, home)).toThrow(
      "SoL-Pi config onlineContextCompact must be boolean",
    );
  });

  it("loads explicit cache ratio and reducer route values", () => {
    const { agentDir, cwd, home } = fixture();
    const path = join(agentDir, "sol-pi.json");
    writeFileSync(path, JSON.stringify({
      version: 1,
      cacheWriteReadRatio: 0,
      evidencePreservingReducerProvider: "  test-provider\t",
      evidencePreservingReducerModel: "\n test-reducer-model  ",
    }));
    expect(loadSolPiConfig(cwd, agentDir, true, home)).toMatchObject({
      cacheWriteReadRatio: 0,
      evidencePreservingReducerProvider: "test-provider",
      evidencePreservingReducerModel: "test-reducer-model",
    });
  });

  it.each([
    ["evidencePreservingReducerProvider", ""],
    ["evidencePreservingReducerProvider", 12],
    ["evidencePreservingReducerModel", ""],
    ["evidencePreservingReducerModel", 12],
  ] as const)("rejects invalid reducer route strings: %s=%j", (key, value) => {
    const { agentDir, cwd, home } = fixture();
    const path = join(agentDir, "sol-pi.json");
    writeFileSync(path, JSON.stringify({ version: 1, [key]: value }));
    expect(() => loadSolPiConfig(cwd, agentDir, true, home)).toThrow(
      `SoL-Pi config ${key} must be a non-empty string`,
    );
  });

  it.each([null, "12.5", -1])("rejects invalid cache ratio: %j", (cacheWriteReadRatio) => {
    const { agentDir, cwd, home } = fixture();
    const path = join(agentDir, "sol-pi.json");
    writeFileSync(path, JSON.stringify({ version: 1, cacheWriteReadRatio }));
    expect(() => loadSolPiConfig(cwd, agentDir, true, home)).toThrow(
      "SoL-Pi config cacheWriteReadRatio must be a finite non-negative number",
    );
  });

  it("wraps malformed JSON with the config path", () => {
    const { agentDir, cwd, home } = fixture();
    mkdirSync(join(cwd, PROJECT_CONFIG_DIR));
    const path = join(cwd, PROJECT_CONFIG_DIR, "sol-pi.json");
    writeFileSync(path, "{");
    expect(() => loadSolPiConfig(cwd, agentDir, true, home)).toThrow(`Unable to read SoL-Pi config ${path}`);
  });

  it("resolves DSH_HOME or ~/.dsh", () => {
    expect(resolveDshHome({ DSH_HOME: "/tmp/custom-home" })).toBe("/tmp/custom-home");
    expect(resolveDshHome({ DSH_HOME: "   " })).toContain(".dsh");
  });
});
