import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apply, registerConfiguredFeatures, DEFAULT_CONFIG } from "../src/index.js";
import {
  FakeContext,
  FakeFs,
  FakeShell,
  FakeWorkingDirectory,
  cleanupDirs,
  tempDir,
  withDshHome,
} from "./helpers.js";

const dirs: string[] = [];
let restoreHome: () => void;

beforeEach(async () => {
  const home = await tempDir("sol-pi-root-home-");
  dirs.push(home);
  restoreHome = withDshHome(home);
});

afterEach(async () => {
  restoreHome();
  await cleanupDirs(dirs);
});

function context(cwd: string): FakeContext {
  const ctx = new FakeContext();
  ctx.provide("fs", new FakeFs());
  ctx.provide("shell", new FakeShell());
  ctx.provide("workingDirectory", new FakeWorkingDirectory(cwd));
  ctx.provide("tools", ctx.tools);
  return ctx;
}

describe("dsh-sol-pi root plugin", () => {
  it("composes all four v1 mechanisms from a parsed SoL-Pi config", async () => {
    const cwd = await tempDir("sol-pi-root-cwd-");
    dirs.push(cwd);
    const ctx = context(cwd);
    registerConfiguredFeatures(ctx as any, {
      ...DEFAULT_CONFIG,
      actionFusion: true,
      observationPack: true,
      evidencePreservingReducer: true,
      onlineContextCompact: true,
    });
    expect(ctx.tools.registered.map((tool) => tool.name)).toEqual(["write", "edit", "obs_recall", "update_plan"]);
    expect(ctx.listeners.get("agent/pre-step")).toHaveLength(2);
    expect(ctx.listeners.get("tools/post-execute")).toHaveLength(2);
    expect(ctx.sessions.projections).toHaveLength(1);
  });

  it("composes all six mechanisms, including opt-in v2 hand-off and bash-yield", async () => {
    const cwd = await tempDir("sol-pi-root-cwd-");
    dirs.push(cwd);
    const ctx = context(cwd);
    registerConfiguredFeatures(ctx as any, {
      ...DEFAULT_CONFIG,
      actionFusion: true,
      observationPack: true,
      evidencePreservingReducer: true,
      onlineContextCompact: true,
      v2Handoff: true,
      v2BashYield: true,
    });
    expect(ctx.tools.registered.map((tool) => tool.name)).toEqual([
      "write",
      "edit",
      "obs_recall",
      "update_plan",
      "bash",
    ]);
    expect(ctx.listeners.get("session/event")).toHaveLength(1);
    expect(ctx.listeners.get("tools/post-execute")?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it("registers nothing when all flags default off", async () => {
    const cwd = await tempDir("sol-pi-root-cwd-");
    dirs.push(cwd);
    const ctx = context(cwd);
    registerConfiguredFeatures(ctx as any, DEFAULT_CONFIG);
    expect(ctx.tools.registered).toEqual([]);
    expect(ctx.listeners.get("agent/pre-step")).toBeUndefined();
    expect(ctx.listeners.get("tools/post-execute")).toBeUndefined();
    expect(ctx.sessions.projections).toEqual([]);
  });

  it("keeps the bare bundle host row inert while mechanisms are owned by subpath rows", async () => {
    const cwd = await tempDir("sol-pi-root-cwd-");
    dirs.push(cwd);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(process.env.DSH_HOME!, "sol-pi.json"), JSON.stringify({ version: 1, observationPack: true }));
    const ctx = context(cwd);
    apply(ctx as any, {});
    expect(ctx.tools.registered).toEqual([]);
    expect(ctx.listeners.size).toBe(0);
    expect(ctx.sessions.projections).toEqual([]);
  });

  it("supports registerConfiguredFeatures with a loaded SolPiConfig", async () => {
    const cwd = await tempDir("sol-pi-root-cwd-");
    dirs.push(cwd);
    const ctx = context(cwd);
    registerConfiguredFeatures(ctx as any, { ...DEFAULT_CONFIG, observationPack: true });
    expect(ctx.tools.registered.map((tool) => tool.name)).toEqual(["obs_recall"]);
  });
});
