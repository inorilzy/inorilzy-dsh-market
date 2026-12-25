#!/usr/bin/env node
/**
 * Validate data/plugins.json and docs/market/index.json offline using DSH's official validator.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { marketInstallTarget, parseMarketIndex } from "@deepseek-ai/dsh-plugin-market-index";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const market = pkg.market;
const SITE = (market.site || `https://${market.owner}.github.io`).replace(/\/+$/, "");
const INDEX_PATH = (market.indexPath || "market/index.json").replace(/^\/+/, "");
const INDEX_URL = `${SITE}/${market.repo}/${INDEX_PATH}`;

const data = JSON.parse(readFileSync(join(ROOT, "data/plugins.json"), "utf8"));
if (!Array.isArray(data.plugins) || data.plugins.length === 0) {
  throw new Error("data/plugins.json must define a non-empty plugins array");
}

const indexPath = join(ROOT, "docs/market/index.json");
const rawIndex = JSON.parse(readFileSync(indexPath, "utf8"));
const parsed = parseMarketIndex(rawIndex, INDEX_URL);

// Verify every relative icon exists on disk and install targets build cleanly
for (const plugin of rawIndex.plugins) {
  if (typeof plugin.icon === "string" && plugin.icon.startsWith("./")) {
    const iconDiskPath = join(ROOT, "docs/market", plugin.icon.slice(2));
    if (!existsSync(iconDiskPath)) {
      throw new Error(`Missing icon file for ${plugin.name}: ${iconDiskPath}`);
    }
  }
}

for (const plugin of parsed.plugins) {
  for (const ver of plugin.versions) {
    const target = marketInstallTarget(plugin.name, ver);
    if (!target.spec) {
      throw new Error(`Empty install target for ${plugin.name}@${ver.version}`);
    }
  }
}

console.log(
  `Validation passed: ${parsed.plugins.length} plugin(s), ${parsed.plugins.reduce((n, p) => n + p.versions.length, 0)} version(s).`,
);
