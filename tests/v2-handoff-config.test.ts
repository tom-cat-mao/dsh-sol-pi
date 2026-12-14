import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configFlag, DEFAULT_CONFIG, loadSolPiConfig } from "../src/config.js";
import { apply as applyRoot } from "../src/index.js";
import { apply as applyV2, v2HandoffEnabled } from "../src/v2-handoff/index.js";
import { FakeContext, FakeFs, FakeShell, FakeWorkingDirectory, withDshHome } from "./helpers.js";

const roots: string[] = [];
const restores: (() => void)[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sol-pi-v2-config-"));
  roots.push(root);
  const cwd = join(root, "project");
  const home = join(root, "dsh-home");
  const agentDir = join(home, "agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  return { root, cwd, home, agentDir };
}

afterEach(() => {
  for (const restore of restores.splice(0)) restore();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("SoL-Pi v2 config opt-in and v1 compatibility", () => {
  it("defaults v2Handoff off while keeping all v1 keys intact", () => {
    expect(DEFAULT_CONFIG.v2Handoff).toBe(false);
    expect(DEFAULT_CONFIG).toMatchObject({
      version: 1,
      actionFusion: false,
      observationPack: false,
      evidencePreservingReducer: false,
      onlineContextCompact: false,
      cacheWriteReadRatio: 12.5,
    });
  });

  it("a user config enabling only actionFusion and observationPack leaves v2 disabled and changes nothing else", () => {
    const { cwd, home, agentDir } = fixture();
    writeFileSync(
      join(agentDir, "sol-pi.json"),
      JSON.stringify({ version: 1, actionFusion: true, observationPack: true }),
    );
    const loaded = loadSolPiConfig(cwd, agentDir, false, home);
    expect(loaded).toEqual({
      ...DEFAULT_CONFIG,
      actionFusion: true,
      observationPack: true,
    });
    expect(loaded.v2Handoff).toBe(false);
    expect(loaded.evidencePreservingReducer).toBe(false);
    expect(loaded.onlineContextCompact).toBe(false);
    expect(configFlag(undefined, "v2Handoff", cwd, false)).toBe(false);

    const ctx = new FakeContext();
    restoreWithHome(home);
    ctx.provide("fs", new FakeFs());
    ctx.provide("shell", new FakeShell());
    ctx.provide("workingDirectory", new FakeWorkingDirectory(cwd));
    ctx.provide("tools", ctx.tools);
    applyRoot(ctx as any, {
      actionFusion: loaded.actionFusion,
      observationPack: loaded.observationPack,
      evidencePreservingReducer: loaded.evidencePreservingReducer,
      onlineContextCompact: loaded.onlineContextCompact,
      v2Handoff: loaded.v2Handoff,
    });
    expect(ctx.tools.registered.map((tool) => tool.name)).toEqual(["write", "edit", "obs_recall"]);
    expect(ctx.listeners.get("agent/pre-step")).toHaveLength(1);
    expect(ctx.listeners.get("agent/turn-stopping")).toBeUndefined();
    expect(ctx.listeners.get("session/event")).toBeUndefined();
    expect(ctx.sessions.projections).toHaveLength(1);
  });

  it("enables v2 through the sol-pi.json v2Handoff key or SOLPI_V2_HANDOFF env, and explicit row config overrides", () => {
    const { cwd, home, agentDir } = fixture();
    const path = join(agentDir, "sol-pi.json");
    writeFileSync(path, JSON.stringify({ version: 1, actionFusion: true, observationPack: true, v2Handoff: true }));
    restoreWithHome(home);
    expect(loadSolPiConfig(cwd, agentDir, false, home).v2Handoff).toBe(true);
    expect(v2HandoffEnabled(undefined, false)).toBe(true);
    expect(v2HandoffEnabled(false, false)).toBe(false);
    expect(v2HandoffEnabled(true, false)).toBe(true);

    writeFileSync(path, JSON.stringify({ version: 1, actionFusion: true, observationPack: true, v2Handoff: false }));
    const previous = process.env.SOLPI_V2_HANDOFF;
    restores.push(() => {
      if (previous === undefined) delete process.env.SOLPI_V2_HANDOFF;
      else process.env.SOLPI_V2_HANDOFF = previous;
    });
    process.env.SOLPI_V2_HANDOFF = "true";
    expect(v2HandoffEnabled(undefined, false)).toBe(true);
    expect(v2HandoffEnabled(false, false)).toBe(false);
    process.env.SOLPI_V2_HANDOFF = "0";
    expect(v2HandoffEnabled(undefined, false)).toBe(false);
  });

  it("rejects non-boolean v2Handoff but keeps v1 config validation", () => {
    const { cwd, home, agentDir } = fixture();
    writeFileSync(join(agentDir, "sol-pi.json"), JSON.stringify({ version: 1, v2Handoff: "yes" }));
    expect(() => loadSolPiConfig(cwd, agentDir, false, home)).toThrow(
      "SoL-Pi config v2Handoff must be boolean",
    );
  });

  it("registers v2 listeners and system prompt section only when enabled", () => {
    const disabled = new FakeContext();
    applyV2(disabled as any, {});
    expect(disabled.listeners.size).toBe(0);

    const enabled = new FakeContext();
    const sections: any[] = [];
    enabled.provide("systemPrompt", {
      section(def: any) {
        sections.push(def);
        return () => {};
      },
    });
    applyV2(enabled as any, { enabled: true });
    expect(enabled.listeners.get("agent/pre-step")).toHaveLength(1);
    expect(enabled.listeners.get("agent/turn-stopping")).toHaveLength(1);
    expect(enabled.listeners.get("session/event")).toHaveLength(1);
    expect(enabled.listeners.get("agent/status")).toHaveLength(1);
    expect(enabled.listeners.get("agent/created")).toHaveLength(1);
    expect(sections).toHaveLength(1);
    expect(sections[0].name).toBe("sol-pi:v2-handoff");
  });

  it("ships the sol-pi-v2-handoff bundle row with no explicit enabled value", () => {
    const patch = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
    expect(patch).toContain("id: sol-pi-v2-handoff");
    expect(patch).toContain("name: 'dsh-sol-pi/v2-handoff'");
    const row = patch.slice(patch.indexOf("id: sol-pi-v2-handoff"));
    expect(row).not.toMatch(/enabled\s*:/);
  });
});

function restoreWithHome(home: string) {
  const restore = withDshHome(home);
  restores.push(restore);
}
