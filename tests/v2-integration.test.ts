import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apply as applyBashYield, BASH_YIELD_SERVICE, bashYieldEnabled, type BashYieldService } from "../src/v2-bash-yield/index.js";
import { apply as applyV2Handoff, piEntriesFromSession } from "../src/v2-handoff/index.js";
import { DEFAULT_CONFIG, loadSolPiConfig } from "../src/config.js";
import {
  FakeContext,
  FakeSession,
  FakeShell,
  FakeWorkingDirectory,
  cleanupDirs,
  fakeAgent,
  runTool,
  tempDir,
  withDshHome,
} from "./helpers.js";

const dirs: string[] = [];
let restoreHome: () => void;

beforeEach(async () => {
  const home = await tempDir("sol-pi-v2-integration-home-");
  dirs.push(home);
  restoreHome = withDshHome(home);
});

afterEach(async () => {
  restoreHome();
  await cleanupDirs(dirs);
});

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("v2 hand-off and bash-yield integration", () => {
  it("keeps v2BashYield off by default and enables it by config key or SOLPI_V2_BASH_YIELD", async () => {
    expect(DEFAULT_CONFIG.v2BashYield).toBe(false);
    expect(bashYieldEnabled(undefined, false)).toBe(false);
    expect(bashYieldEnabled(false, false)).toBe(false);
    expect(bashYieldEnabled(true, false)).toBe(true);

    const home = process.env.DSH_HOME!;
    mkdirSync(join(home, "agent"), { recursive: true });
    const path = join(home, "agent", "sol-pi.json");
    writeFileSync(path, JSON.stringify({ version: 1, actionFusion: true, observationPack: true, v2BashYield: true }));
    expect(loadSolPiConfig(process.cwd(), join(home, "agent"), false, home).v2BashYield).toBe(true);
    expect(bashYieldEnabled(undefined, false)).toBe(true);

    writeFileSync(path, JSON.stringify({ version: 1, v2BashYield: "yes" }));
    expect(() => loadSolPiConfig(process.cwd(), join(home, "agent"), false, home)).toThrow(
      "SoL-Pi config v2BashYield must be boolean",
    );
    writeFileSync(path, JSON.stringify({ version: 1, actionFusion: true, observationPack: true }));
    const previous = process.env.SOLPI_V2_BASH_YIELD;
    try {
      process.env.SOLPI_V2_BASH_YIELD = "1";
      expect(bashYieldEnabled(undefined, false)).toBe(true);
      process.env.SOLPI_V2_BASH_YIELD = "0";
      expect(bashYieldEnabled(undefined, false)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.SOLPI_V2_BASH_YIELD;
      else process.env.SOLPI_V2_BASH_YIELD = previous;
    }
  });

  it("ships the sol-pi-v2-bash-yield bundle row disabled by default and package export", () => {
    const patch = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
    expect(patch).toContain("id: sol-pi-v2-bash-yield");
    expect(patch).toContain("name: 'dsh-sol-pi/v2-bash-yield'");
    const row = patch.slice(patch.indexOf("id: sol-pi-v2-bash-yield"));
    expect(row).toMatch(/disabled:\s*true/);
    expect(row).not.toMatch(/enabled\s*:/);
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      exports: Record<string, unknown>;
    };
    expect(pkg.exports["./v2-bash-yield"]).toBeDefined();
  });

  it("exposes the bash-yield service and maps its events for the hand-off controller", async () => {
    const cwd = await tempDir("sol-pi-v2-integration-cwd-");
    dirs.push(cwd);
    const ctx = new FakeContext();
    const shell = new FakeShell();
    ctx.provide("shell", shell);
    ctx.provide("workingDirectory", new FakeWorkingDirectory(cwd));
    ctx.provide("llm", { listProviders: () => [] });
    ctx.provide("systemPrompt", { section: () => () => {} });
    const session = new FakeSession("integration-session", cwd);
    const agent = fakeAgent(session);
    agent.ctx = Object.create(ctx);
    ctx.provide("agents", { list: () => [agent] });

    applyBashYield(ctx as any, { yieldMs: 10 });
    applyV2Handoff(ctx as any, {});

    const service = ctx.get(BASH_YIELD_SERVICE) as BashYieldService | undefined;
    expect(service?.enabled).toBe(true);
    expect(service?.jobsFor(agent)).toBeDefined();

    shell.handler = (spec) =>
      new Promise((resolve) => {
        setTimeout(() => {
          resolve({
            exitCode: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            timeoutMs: spec.timeoutMs,
            stdout: { text: "done\n" },
            stderr: { text: "" },
          });
        }, 30);
      });

    const { value } = await runTool(
      ctx,
      "bash",
      { description: "Run slow job", command: "sleep 0.03" },
      { agent, callId: "integration-call" },
    );
    expect(value).toMatchObject({ kind: "promoted", cwd });
    await tick();

    const entries = piEntriesFromSession(session as any);
    expect(entries.some((entry) => entry.type === "custom" && entry.customType === "sol-pi-v2" && entry.data?.mechanism === "bash-yield")).toBe(true);
  });
});
