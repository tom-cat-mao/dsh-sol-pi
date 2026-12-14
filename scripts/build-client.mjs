import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(root, "src/client/index.js");
const target = resolve(root, "lib/client.js");
const sourceText = readFileSync(source, "utf8");
if (!sourceText.includes("window.__ModuleLoader__.load") || !sourceText.includes("id: 'dsh-sol-pi'")) {
  throw new Error("src/client/index.js does not register the dsh-sol-pi client bundle");
}
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, sourceText);
console.log(`built ${target}`);
