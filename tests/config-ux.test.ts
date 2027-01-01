import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { Config as ActionFusionConfig } from "../src/action-fusion/index.js";
import { Config as ObservationPackConfig } from "../src/observation-pack/index.js";
import { Config as ReducerConfig } from "../src/evidence-preserving-reducer/index.js";
import { Config as OnlineCompactConfig } from "../src/online-context-compact/index.js";
import { Config as V2HandoffConfig } from "../src/v2-handoff/index.js";
import { Config as BashYieldConfig } from "../src/v2-bash-yield/index.js";
import {
  FakeContext,
  FakeSession,
  cleanupDirs,
  fakeAgent,
  tempDir,
  withDshHome,
} from "./helpers.js";
import { apply as applyObservationPack, FULL_SENDS, THRESHOLD_BYTES } from "../src/observation-pack/index.js";

function fieldSchema(config: unknown, field: string): any {
  return (config as { dict?: Record<string, any> }).dict?.[field];
}

function expectVolatileFields(config: unknown, fields: readonly string[]): void {
  for (const field of fields) {
    const schema = fieldSchema(config, field);
    expect(schema, field).toBeDefined();
    expect(schema.meta.volatile, field).toBe(true);
    expect(schema.meta.default, field).toBeDefined();
  }
  expect(fieldSchema(config, "enabled")).toBeUndefined();
}

describe("configuration UX contracts", () => {
  it("ships row switches as the source of truth with expected defaults", () => {
    const patch = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
    expect(patch).toMatch(/id: sol-pi-bundle\n\s+name: 'dsh-sol-pi'/);
    const row = (id: string): string => {
      const start = patch.indexOf(`- id: ${id}\n`);
      expect(start, id).toBeGreaterThanOrEqual(0);
      const next = patch.indexOf("\n    - id:", start + 1);
      return patch.slice(start, next < 0 ? undefined : next);
    };
    expect(row("sol-pi-action-fusion")).toMatch(/disabled:\s*false/);
    expect(row("sol-pi-observation-pack")).toMatch(/disabled:\s*false/);
    for (const id of [
      "sol-pi-evidence-preserving-reducer",
      "sol-pi-online-context-compact",
      "sol-pi-v2-handoff",
      "sol-pi-v2-bash-yield",
    ]) {
      expect(row(id), id).toMatch(/disabled:\s*true/);
      expect(row(id), id).not.toMatch(/\benabled\s*:/);
    }
  });

  it("declares volatile schemas with defaults and no legacy enabled gate", () => {
    expectVolatileFields(ActionFusionConfig, ["thenRunDefaultTimeoutSeconds"]);
    expectVolatileFields(ObservationPackConfig, ["thresholdBytes", "fullSends"]);
    expectVolatileFields(ReducerConfig, ["reducerProvider", "reducerModel", "minBytes", "timeoutMs"]);
    expectVolatileFields(OnlineCompactConfig, ["cacheWriteReadRatio", "keepRecentTokens"]);
    expectVolatileFields(V2HandoffConfig, ["handoffModel", "judgeModel", "summaryModel", "pricedCompaction"]);
    expect(fieldSchema(V2HandoffConfig, "pricedCompaction").meta.default).toBe(false);
    expect(fieldSchema(V2HandoffConfig, "summaryModel").meta.description).not.toContain("/note");
    expectVolatileFields(BashYieldConfig, ["yieldMs", "gpu", "maxJobs"]);
    expect(fieldSchema(ObservationPackConfig, "thresholdBytes").meta.default).toBe(THRESHOLD_BYTES);
    expect(fieldSchema(ObservationPackConfig, "fullSends").meta.default).toBe(FULL_SENDS);
  });

  it("reads volatile config getters at operation time", async () => {
    const home = await tempDir("sol-pi-volatile-");
    const restore = withDshHome(home);
    try {
      let threshold = 1_000_000;
      const ctx = new FakeContext();
      applyObservationPack(ctx as any, {
        thresholdBytes: { get: () => threshold },
        fullSends: { get: () => 1 },
      } as any);
      const session = new FakeSession("volatile-session", join(home, "work"), ctx.sessions.projections);
      session.appendMessage("user", [{ type: "text", text: "go" }], "user-1");
      session.appendToolResult(`head\n${"line\n".repeat(100)}tail`, "call-1", "tool-1");
      session.appendMessage("assistant", [{ type: "text", text: "one" }], "assistant-1");
      const agent = fakeAgent(session);
      const signal = new AbortController().signal;
      await ctx.waterfall("agent/pre-step", { agent, signal }, async () => ({ kind: "enter", messages: [] }));
      expect(session.events.filter((event: any) => event.type === "sol-pi/observation-pack")).toHaveLength(0);

      threshold = 100;
      await ctx.waterfall("agent/pre-step", { agent, signal }, async () => ({ kind: "enter", messages: [] }));
      expect(session.events.filter((event: any) => event.type === "sol-pi/observation-pack")).toHaveLength(1);
    } finally {
      restore();
      await cleanupDirs([home]);
    }
  });

  it("declares the client export and dsh.client web declaration", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      exports: Record<string, unknown>;
      dsh: { client?: { platform?: string; inject?: string[]; external?: string[] } };
    };
    expect(pkg.exports["./client"]).toBe("./lib/client.js");
    expect(pkg.dsh.client).toMatchObject({ platform: "web" });
    expect(pkg.dsh.client?.inject).toEqual(expect.arrayContaining([
      "@deepseek-ai/dsh-client-ui-renderer",
      "@deepseek-ai/dsh-client-locale",
      "@deepseek-ai/dsh-client-ui-settings",
      "@deepseek-ai/dsh-client-ui-plugin-manager",
    ]));
    expect(pkg.dsh.client?.external).toEqual([]);
  });

  it("registers a lazy-CJS client bundle with bundle and row config slots", async () => {
    const source = readFileSync(new URL("../src/client/index.js", import.meta.url), "utf8");
    let registration: any;
    const appended: any[] = [];
    const sandbox: any = {
      window: { __ModuleLoader__: { load(value: unknown) { registration = value; } } },
      document: {
        createElement() { return { setAttribute() {}, textContent: "", remove() {} }; },
        head: { append(node: unknown) { appended.push(node); } },
      },
      console,
    };
    vm.runInNewContext(source, sandbox, { filename: "src/client/index.js" });
    expect(registration?.id).toBe("dsh-sol-pi");
    expect(typeof registration?.factory).toBe("function");

    const fakeReact = {
      createElement: (...args: unknown[]) => args,
      useState: (initial: unknown) => [initial, () => {}],
      useCallback: (fn: unknown) => fn,
    };
    const required: string[] = [];
    const exports = registration.factory((id: string) => {
      required.push(id);
      if (id === "react") return fakeReact;
      throw new Error(`unexpected client require: ${id}`);
    });
    expect(required).toEqual(["react"]);
    expect(exports.name).toBe("sol-pi");
    expect(exports.inject).toEqual(expect.arrayContaining(["slots", "locale", "configForms"]));
    expect(typeof exports.apply).toBe("function");

    const registrations: any[] = [];
    const forms = new Map<string, any>();
    const ctx: any = {
      effect(fn: () => unknown) {
        const dispose = fn();
        return typeof dispose === "function" ? dispose : () => {};
      },
      locale: {
        register(ns: string, dicts: Record<string, Record<string, string>>) {
          expect(ns).toBe("solPi");
          expect(Object.keys(dicts)).toEqual(expect.arrayContaining(["en", "zh"]));
          expect(Object.keys(dicts.en!).sort()).toEqual(Object.keys(dicts.zh!).sort());
          return () => {};
        },
      },
      configForms: {
        get(id: string) {
          const form = {
            id,
            getSnapshot: () => ({ status: "ready", value: {}, base: {}, user: {}, writable: true, revision: 1 }),
            subscribe: () => () => {},
            mutate: async () => true,
          };
          forms.set(id, form);
          return form;
        },
      },
      slots: {
        inject(name: string, callback: () => () => void) {
          expect(typeof name).toBe("string");
          return callback();
        },
        register(options: unknown, component: unknown) {
          registrations.push({ options, component });
          return () => {};
        },
      },
    };
    exports.apply(ctx);
    expect(appended).toHaveLength(1);
    expect(registrations.map((entry) => entry.options.name)).toEqual([
      "plugins.bundle.config",
      ...Array(6).fill("plugins.row.config"),
    ]);
    expect(registrations[0].options.key).toBe("dsh-sol-pi");
    expect(registrations[0].options.locale).toBe("solPi");
    const face = registrations[0].options.inject();
    expect(Object.keys(face.hooks).sort()).toEqual([
      "actionFusion",
      "evidencePreservingReducer",
      "observationPack",
      "onlineContextCompact",
      "v2BashYield",
      "v2Handoff",
    ]);
    expect(await face.mutate("actionFusion", [{ op: "set", path: ["thenRunDefaultTimeoutSeconds"], value: 5 }], 1)).toBe(true);
    expect(forms.get("sol-pi-action-fusion")?.mutate).toBeDefined();
    const rowKeys = registrations.slice(1).map((entry) => entry.options.key);
    expect(rowKeys).toEqual([
      "dsh-sol-pi#sol-pi-action-fusion",
      "dsh-sol-pi#sol-pi-observation-pack",
      "dsh-sol-pi#sol-pi-evidence-preserving-reducer",
      "dsh-sol-pi#sol-pi-online-context-compact",
      "dsh-sol-pi#sol-pi-v2-handoff",
      "dsh-sol-pi#sol-pi-v2-bash-yield",
    ]);
    expect(registrations[1].component({ view: "summary", t: (key: string) => key })).toBe("row.actionFusion.desc");
  });

  it("validates the built lib/client.js artifact when present", () => {
    const builtPath = new URL("../lib/client.js", import.meta.url);
    if (!existsSync(builtPath)) return;
    let registration: any;
    vm.runInNewContext(readFileSync(builtPath, "utf8"), {
      window: { __ModuleLoader__: { load(value: unknown) { registration = value; } } },
    });
    expect(registration?.id).toBe("dsh-sol-pi");
    expect(typeof registration?.factory).toBe("function");
    const fakeReact = { createElement: () => null, useState: (initial: unknown) => [initial, () => {}], useCallback: (fn: unknown) => fn };
    const required: string[] = [];
    const exports = registration.factory((id: string) => {
      required.push(id);
      if (id === "react") return fakeReact;
      throw new Error(`unexpected client require: ${id}`);
    });
    expect(required).toEqual(["react"]);
    expect(exports.inject).toEqual(expect.arrayContaining(["slots", "locale", "configForms"]));
    expect(typeof exports.apply).toBe("function");
  });
});
