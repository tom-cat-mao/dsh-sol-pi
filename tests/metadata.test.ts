import { readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAX_ICON_BYTES = 256 * 1024;
const ROW_SUBPATHS = [
  "action-fusion",
  "observation-pack",
  "evidence-preserving-reducer",
  "online-context-compact",
  "v2-handoff",
  "v2-bash-yield",
] as const;

interface LocaleDocument {
  meta?: {
    title?: unknown;
    description?: unknown;
    detail?: unknown;
  };
}

function resolvePackageResource(specifier: string): string {
  return fileURLToPath(import.meta.resolve(specifier));
}

function assertInsideRoot(filePath: string): void {
  const rel = relative(ROOT, filePath);
  expect(rel).not.toBe("");
  expect(rel).not.toBe("..");
  expect(rel.startsWith(`..${sep}`)).toBe(false);
  expect(isAbsolute(rel)).toBe(false);
}

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

describe("dsh display metadata", () => {
  it("declares valid bundle manifest metadata and exports", () => {
    const manifestPath = resolvePackageResource("dsh-sol-pi/package.json");
    expect(manifestPath).toBe(resolve(ROOT, "package.json"));

    const pkg = readJson<{
      name: string;
      icon?: string;
      files?: string[];
      description?: string;
      dsh?: { bundle?: { patch?: string } };
    }>(manifestPath);

    expect(pkg.name).toBe("dsh-sol-pi");
    expect(pkg.icon).toBe("./assets/icon.svg");
    expect(pkg.dsh?.bundle?.patch).toBe("./cordis.patch.yml");
    expect(pkg.files).toEqual(expect.arrayContaining(["locale", "assets", "docs", "README.md", "README.zh.md"]));
    expect(pkg.description).toContain("Action Fusion");
    expect(pkg.description).toContain("Hand-off");
    expect(pkg.description).toContain("Bash Yield");

    const patchText = readFileSync(resolve(ROOT, "cordis.patch.yml"), "utf8");
    for (const subpath of ROW_SUBPATHS) {
      expect(patchText).toContain(`dsh-sol-pi/${subpath}`);
    }
  });

  it("resolves bundle icon, locales, and detail markdown documents", () => {
    const bundleIcon = resolvePackageResource("dsh-sol-pi/icon");
    assertInsideRoot(bundleIcon);
    expect(extname(bundleIcon).toLowerCase()).toBe(".svg");
    const iconStat = statSync(bundleIcon);
    expect(iconStat.isFile()).toBe(true);
    expect(iconStat.size).toBeLessThanOrEqual(MAX_ICON_BYTES);
    expect(readFileSync(bundleIcon, "utf8")).toContain("<svg");

    const enPath = resolvePackageResource("dsh-sol-pi/locale/en.json");
    const zhPath = resolvePackageResource("dsh-sol-pi/locale/zh.json");
    expect(dirname(zhPath)).toBe(dirname(enPath));

    for (const [localePath, expectedDetail] of [
      [enPath, "README.md"],
      [zhPath, "README.zh.md"],
    ] as const) {
      const data = readJson<LocaleDocument>(localePath);
      expect(typeof data.meta?.title).toBe("string");
      expect((data.meta?.title as string).trim().length).toBeGreaterThan(0);
      expect(typeof data.meta?.description).toBe("string");
      expect((data.meta?.description as string).trim().length).toBeGreaterThan(0);
      expect(data.meta?.detail).toBe(expectedDetail);

      const detailPath = resolve(ROOT, expectedDetail);
      assertInsideRoot(detailPath);
      expect(statSync(detailPath).isFile()).toBe(true);
      expect(readFileSync(detailPath, "utf8").trim().length).toBeGreaterThan(0);
    }
  });

  it("resolves en/zh locales and SVG icons for all six cordis.patch.yml rows", () => {
    for (const subpath of ROW_SUBPATHS) {
      const enPath = resolvePackageResource(`dsh-sol-pi/${subpath}/locale/en.json`);
      const zhPath = resolvePackageResource(`dsh-sol-pi/${subpath}/locale/zh.json`);
      assertInsideRoot(enPath);
      assertInsideRoot(zhPath);
      expect(dirname(zhPath)).toBe(dirname(enPath));

      for (const localePath of [enPath, zhPath]) {
        const data = readJson<LocaleDocument>(localePath);
        expect(typeof data.meta?.title).toBe("string");
        expect((data.meta?.title as string).trim().length).toBeGreaterThan(0);
        expect(typeof data.meta?.description).toBe("string");
        expect((data.meta?.description as string).trim().length).toBeGreaterThan(0);
      }

      const rowIcon = resolvePackageResource(`dsh-sol-pi/${subpath}/icon`);
      assertInsideRoot(rowIcon);
      expect(extname(rowIcon).toLowerCase()).toBe(".svg");
      const iconStat = statSync(rowIcon);
      expect(iconStat.isFile()).toBe(true);
      expect(iconStat.size).toBeLessThanOrEqual(MAX_ICON_BYTES);
      expect(readFileSync(rowIcon, "utf8")).toContain("<svg");
    }
  });
});
