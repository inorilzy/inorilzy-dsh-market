#!/usr/bin/env node
/**
 * Build docs/market/index.json (DSH Plugin Market Index Format 1) from data/plugins.json.
 *
 * Supports:
 * - Git repositories (standalone repos and monorepo subdirectories via source.path)
 * - npm packages (official npmjs or custom registry via source.registry)
 *
 * Every generated index is validated with @deepseek-ai/dsh-plugin-market-index before writing.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { parseMarketIndex } from "@deepseek-ai/dsh-plugin-market-index";
import semver from "semver";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_PATH = join(ROOT, "data/plugins.json");
const OUT_DIR = join(ROOT, "docs/market");
const OUT_PATH = join(OUT_DIR, "index.json");
const ICONS_DIR = join(OUT_DIR, "icons");

const pkgMeta = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const marketCfg = pkgMeta.market;
const SITE = (marketCfg.site || `https://${marketCfg.owner}.github.io`).replace(/\/+$/, "");
const INDEX_PATH = (marketCfg.indexPath || "market/index.json").replace(/^\/+/, "");
const INDEX_URL = `${SITE}/${marketCfg.repo}/${INDEX_PATH}`;

const ALLOWED_ICON_EXTS = new Set([".svg", ".png", ".jpg", ".jpeg", ".webp"]);
const MAX_ICON_BYTES = 256 * 1024;
const COMMIT_RE = /^[0-9a-f]{40}$/u;

function resolveGithubToken() {
  const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  try {
    const token = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return token || null;
  } catch {
    return null;
  }
}

const GITHUB_TOKEN = resolveGithubToken();

async function fetchWithRetry(url, init = {}, attempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, init);
      if (res.status === 404) return res;
      if (res.ok) return res;
      if (res.status >= 500 || res.status === 429) {
        lastError = new Error(`HTTP ${res.status} for ${url}`);
      } else {
        const body = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status} for ${url}: ${body.slice(0, 200)}`);
      }
    } catch (err) {
      lastError = err;
    }
    if (attempt < attempts) {
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  throw lastError;
}

function githubHeaders(extra = {}) {
  return {
    Accept: "application/vnd.github+json",
    "User-Agent": `${marketCfg.owner}-${marketCfg.repo}`,
    "X-GitHub-Api-Version": "2022-11-28",
    ...(GITHUB_TOKEN ? { Authorization: `Bearer ${GITHUB_TOKEN}` } : {}),
    ...extra,
  };
}

async function ghJson(apiPath, { allow404 = false } = {}) {
  const url = `https://api.github.com${apiPath}`;
  const res = await fetchWithRetry(url, { headers: githubHeaders() });
  if (res.status === 404 && allow404) return null;
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`GitHub API ${apiPath} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function ghRaw(repo, ref, filePath) {
  const normalized = filePath.replace(/^\/+/, "");
  const url = `https://api.github.com/repos/${repo}/contents/${normalized.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`;
  const res = await fetchWithRetry(url, {
    headers: githubHeaders({ Accept: "application/vnd.github.raw+json" }),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GitHub raw fetch failed (${res.status}) for ${repo}@${ref}:${normalized}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return buf;
}

function isObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmptyString(v) {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function hasBundlePatch(manifest) {
  const patch = manifest?.dsh?.bundle?.patch;
  if (typeof patch === "string") return patch.trim() !== "";
  if (Array.isArray(patch) && patch.length > 0) {
    return patch.every((item) => typeof item === "string" && item.trim() !== "");
  }
  return false;
}

function deriveDshRange(manifest) {
  const explicit = nonEmptyString(manifest?.engines?.dsh);
  if (explicit) {
    if (explicit.startsWith("workspace:")) return { invalid: true };
    if (semver.validRange(explicit) === null) return { invalid: true };
    return { range: explicit };
  }
  const peers = manifest?.peerDependencies;
  if (!isObject(peers)) return { range: undefined };
  const ranges = [];
  for (const [dep, spec] of Object.entries(peers)) {
    if (dep !== "@deepseek-ai/dsh" && !dep.startsWith("@deepseek-ai/dsh-")) continue;
    const text = nonEmptyString(spec);
    if (!text) continue;
    if (text.startsWith("workspace:") || semver.validRange(text) === null) {
      return { invalid: true };
    }
    ranges.push(text);
  }
  if (ranges.length === 0) return { range: undefined };
  const joined = ranges.join(" ");
  if (semver.validRange(joined) === null) return { invalid: true };
  return { range: joined };
}

function resolvePackageFile(basePath, relFile) {
  const cleaned = relFile.replace(/^\.\//, "").replace(/^\/+/, "");
  return basePath ? posix.join(basePath, cleaned) : cleaned;
}

function detectIconRelPath(manifest) {
  const fromField = nonEmptyString(manifest?.icon);
  if (fromField) return fromField;
  const exp = manifest?.exports?.["./icon"];
  if (typeof exp === "string" && exp.trim()) return exp.trim();
  if (isObject(exp) && typeof exp.default === "string" && exp.default.trim()) {
    return exp.default.trim();
  }
  return undefined;
}

function safeIconFilename(packageName, ext) {
  const base = packageName.replace(/^@/, "").replace(/[^a-zA-Z0-9._-]+/g, "-");
  return `${base}${ext.toLowerCase()}`;
}

function mergeLocalized(overrideVal, autoEn, autoZh, fallbackEn) {
  if (typeof overrideVal === "string" && overrideVal.trim()) return overrideVal.trim();
  const out = {};
  if (isObject(overrideVal)) {
    for (const [lang, val] of Object.entries(overrideVal)) {
      if (nonEmptyString(val)) out[lang] = val.trim();
    }
  }
  if (!out.en && nonEmptyString(autoEn)) out.en = autoEn.trim();
  if (!out.zh && nonEmptyString(autoZh)) out.zh = autoZh.trim();
  if (!out.en && nonEmptyString(fallbackEn)) out.en = fallbackEn.trim();
  if (Object.keys(out).length === 0) return undefined;
  if (!out.en) out.en = Object.values(out)[0];
  return out;
}

function uniqueStrings(...lists) {
  const seen = new Set();
  const result = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const text = nonEmptyString(item);
      if (text && !seen.has(text)) {
        seen.add(text);
        result.push(text);
      }
    }
  }
  return result;
}

function toUnixSeconds(isoString) {
  const ms = Date.parse(isoString);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.floor(ms / 1000);
}

function parseVersionFromTag(tag, tagPrefix = "v") {
  if (tagPrefix) {
    if (!tag.startsWith(tagPrefix)) return null;
    const rest = tag.slice(tagPrefix.length);
    return semver.valid(rest);
  }
  return semver.valid(tag.replace(/^v/u, ""));
}

async function buildGitPlugin(entry, usedIcons) {
  const { repo, path: subPath, tagPrefix, maxVersions = 10 } = entry.source;
  const repoInfo = await ghJson(`/repos/${repo}`);
  const repoUrl = `https://github.com/${repo}`;

  const [releases, tags] = await Promise.all([
    ghJson(`/repos/${repo}/releases?per_page=100`),
    ghJson(`/repos/${repo}/tags?per_page=100`),
  ]);

  const tagCommitMap = new Map();
  for (const t of tags) {
    if (t?.name && t?.commit?.sha) {
      tagCommitMap.set(t.name, t.commit.sha);
    }
  }

  const candidates = [];
  const seenTags = new Set();

  for (const rel of releases) {
    if (!rel || rel.draft || !rel.tag_name) continue;
    const parsedVer = parseVersionFromTag(rel.tag_name, tagPrefix);
    if (!parsedVer) continue;
    seenTags.add(rel.tag_name);
    candidates.push({
      tag: rel.tag_name,
      parsedVer,
      publishedAt: rel.published_at || rel.created_at || null,
      commit: tagCommitMap.get(rel.tag_name) || null,
    });
  }

  // Fallback to tags if no matching releases exist
  if (candidates.length === 0) {
    for (const t of tags) {
      if (!t?.name || seenTags.has(t.name)) continue;
      const parsedVer = parseVersionFromTag(t.name, tagPrefix);
      if (!parsedVer) continue;
      candidates.push({
        tag: t.name,
        parsedVer,
        publishedAt: null,
        commit: t.commit?.sha || null,
      });
    }
  }

  candidates.sort((a, b) => semver.rcompare(a.parsedVer, b.parsedVer));

  const validVersions = [];
  const seenVersions = new Set();
  let topManifest = null;
  let topCommit = null;

  for (const cand of candidates) {
    if (validVersions.length >= maxVersions) break;

    let commitSha = cand.commit;
    let publishedAt = cand.publishedAt;

    if (!commitSha || !publishedAt) {
      const commitInfo = await ghJson(`/repos/${repo}/commits/${encodeURIComponent(cand.tag)}`, {
        allow404: true,
      });
      if (!commitInfo?.sha) continue;
      commitSha = commitSha || commitInfo.sha;
      publishedAt =
        publishedAt ||
        commitInfo.commit?.committer?.date ||
        commitInfo.commit?.author?.date ||
        null;
    }

    if (!COMMIT_RE.test(commitSha)) continue;
    const publishTimestamp = publishedAt ? toUnixSeconds(publishedAt) : null;
    if (publishTimestamp === null) continue;

    const pkgBuf = await ghRaw(repo, commitSha, resolvePackageFile(subPath, "package.json"));
    if (!pkgBuf) continue;

    let manifest;
    try {
      manifest = JSON.parse(pkgBuf.toString("utf8"));
    } catch {
      continue;
    }

    if (manifest.private === true) continue;
    if (manifest.name !== entry.name) continue;
    if (!hasBundlePatch(manifest)) continue;

    const exactVersion = semver.valid(manifest.version);
    if (!exactVersion || seenVersions.has(exactVersion)) continue;

    const dshCompat = deriveDshRange(manifest);
    if (dshCompat.invalid) continue;

    seenVersions.add(exactVersion);

    const versionRecord = {
      version: exactVersion,
      publishTimestamp,
      source: {
        type: "git",
        url: repoUrl,
        commit: commitSha,
        ...(subPath ? { path: subPath } : {}),
      },
      ...(dshCompat.range ? { engines: { dsh: dshCompat.range } } : {}),
    };

    validVersions.push(versionRecord);
    if (topManifest === null) {
      topManifest = manifest;
      topCommit = commitSha;
    }
  }

  if (validVersions.length === 0 || !topManifest || !topCommit) {
    throw new Error(`Plugin ${entry.name} (${repo}) has no valid publishable DSH bundle versions`);
  }

  // Read localized metadata from the latest valid commit
  let localeEn = null;
  let localeZh = null;
  const [enBuf, zhBuf] = await Promise.all([
    ghRaw(repo, topCommit, resolvePackageFile(subPath, "locale/en.json")),
    ghRaw(repo, topCommit, resolvePackageFile(subPath, "locale/zh.json")),
  ]);
  if (enBuf) {
    try {
      localeEn = JSON.parse(enBuf.toString("utf8"));
    } catch {}
  }
  if (zhBuf) {
    try {
      localeZh = JSON.parse(zhBuf.toString("utf8"));
    } catch {}
  }

  // Fetch icon from the latest valid commit if present
  let iconRef;
  const iconRel = entry.iconPath || detectIconRelPath(topManifest);
  if (iconRel) {
    const ext = extname(iconRel).toLowerCase();
    if (ALLOWED_ICON_EXTS.has(ext)) {
      const iconBuf = await ghRaw(repo, topCommit, resolvePackageFile(subPath, iconRel));
      if (iconBuf && iconBuf.length > 0 && iconBuf.length <= MAX_ICON_BYTES) {
        mkdirSync(ICONS_DIR, { recursive: true });
        const filename = safeIconFilename(entry.name, ext);
        writeFileSync(join(ICONS_DIR, filename), iconBuf);
        usedIcons.add(filename);
        iconRef = `./icons/${filename}`;
      }
    }
  }

  const title = mergeLocalized(
    entry.title,
    localeEn?.meta?.title,
    localeZh?.meta?.title,
    entry.name,
  );
  const description = mergeLocalized(
    entry.description,
    localeEn?.meta?.description,
    localeZh?.meta?.description,
    nonEmptyString(topManifest.description) || nonEmptyString(repoInfo.description),
  );
  const author =
    nonEmptyString(entry.author) ||
    (typeof topManifest.author === "string"
      ? nonEmptyString(topManifest.author)
      : nonEmptyString(topManifest.author?.name)) ||
    repo.split("/")[0];

  const homepage =
    nonEmptyString(entry.homepage) ||
    nonEmptyString(topManifest.homepage) ||
    nonEmptyString(repoInfo.homepage) ||
    `${repoUrl}#readme`;

  const keywords = uniqueStrings(entry.keywords, topManifest.keywords);

  const pluginMetadata = {
    ...(entry.category ? { category: entry.category } : {}),
    ...(keywords.length > 0 ? { keywords } : {}),
    ...(Array.isArray(entry.labels) && entry.labels.length > 0 ? { labels: entry.labels } : {}),
    ...(typeof repoInfo.stargazers_count === "number"
      ? { sortKeys: { stars: repoInfo.stargazers_count } }
      : {}),
  };

  return {
    name: entry.name,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(iconRef ? { icon: iconRef } : {}),
    ...(author ? { author } : {}),
    homepage,
    repository: {
      url: repoUrl,
      ...(subPath ? { directory: subPath } : {}),
    },
    metadata: pluginMetadata,
    versions: validVersions,
  };
}

async function buildNpmPlugin(entry) {
  const registry = (entry.source.registry || "https://registry.npmjs.org").replace(/\/+$/, "");
  const pkgName = entry.source.package || entry.name;
  const maxVersions = entry.source.maxVersions || 10;

  const res = await fetchWithRetry(`${registry}/${encodeURIComponent(pkgName)}`, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`npm registry lookup failed for ${pkgName} (${res.status})`);
  }
  const packument = await res.json();
  const times = packument.time || {};
  const allVersions = Object.entries(packument.versions || {})
    .filter(([v]) => semver.valid(v))
    .sort(([a], [b]) => semver.rcompare(a, b));

  const validVersions = [];
  let topManifest = null;

  for (const [ver, manifest] of allVersions) {
    if (validVersions.length >= maxVersions) break;
    if (!manifest || manifest.deprecated || manifest.private === true) continue;
    if (manifest.name !== entry.name) continue;
    if (!hasBundlePatch(manifest)) continue;
    const ts = times[ver] ? toUnixSeconds(times[ver]) : null;
    if (ts === null) continue;
    const dshCompat = deriveDshRange(manifest);
    if (dshCompat.invalid) continue;

    validVersions.push({
      version: ver,
      publishTimestamp: ts,
      source: {
        type: "npm",
        ...(entry.source.registry ? { registry: entry.source.registry } : {}),
      },
      ...(dshCompat.range ? { engines: { dsh: dshCompat.range } } : {}),
    });
    if (!topManifest) topManifest = manifest;
  }

  if (validVersions.length === 0 || !topManifest) {
    throw new Error(`npm plugin ${entry.name} has no valid DSH bundle versions`);
  }

  let stars;
  let repoUrl = entry.repo ? `https://github.com/${entry.repo}` : undefined;
  if (entry.repo) {
    const repoInfo = await ghJson(`/repos/${entry.repo}`, { allow404: true });
    if (typeof repoInfo?.stargazers_count === "number") {
      stars = repoInfo.stargazers_count;
    }
  }

  const title = mergeLocalized(entry.title, entry.name, undefined, entry.name);
  const description = mergeLocalized(
    entry.description,
    nonEmptyString(topManifest.description),
    undefined,
    nonEmptyString(packument.description),
  );
  const author =
    nonEmptyString(entry.author) ||
    (typeof topManifest.author === "string"
      ? nonEmptyString(topManifest.author)
      : nonEmptyString(topManifest.author?.name));

  const homepage =
    nonEmptyString(entry.homepage) ||
    nonEmptyString(topManifest.homepage) ||
    (repoUrl ? `${repoUrl}#readme` : undefined);

  const keywords = uniqueStrings(entry.keywords, topManifest.keywords);

  return {
    name: entry.name,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(author ? { author } : {}),
    ...(homepage ? { homepage } : {}),
    ...(repoUrl ? { repository: { url: repoUrl } } : {}),
    metadata: {
      ...(entry.category ? { category: entry.category } : {}),
      ...(keywords.length > 0 ? { keywords } : {}),
      ...(Array.isArray(entry.labels) && entry.labels.length > 0 ? { labels: entry.labels } : {}),
      ...(typeof stars === "number" ? { sortKeys: { stars } } : {}),
    },
    versions: validVersions,
  };
}

async function main() {
  const config = JSON.parse(readFileSync(DATA_PATH, "utf8"));
  const usedIcons = new Set();
  const plugins = [];

  for (const entry of config.plugins) {
    let built;
    if (entry.source?.type === "git") {
      built = await buildGitPlugin(entry, usedIcons);
    } else if (entry.source?.type === "npm") {
      built = await buildNpmPlugin(entry);
    } else {
      throw new Error(`Unsupported source type for ${entry.name}: ${entry.source?.type}`);
    }

    // Validate each plugin individually for clear diagnostics
    parseMarketIndex(
      {
        format: 1,
        title: config.title,
        description: config.description,
        metadata: config.metadata,
        plugins: [built],
      },
      INDEX_URL,
    );
    plugins.push(built);
    console.log(
      `[ok] ${built.name}: ${built.versions.length} version(s), latest=${built.versions[0].version}`,
    );
  }

  const document = {
    format: 1,
    title: config.title,
    description: config.description,
    metadata: config.metadata,
    plugins,
  };

  // Final whole-document validation using DSH's official validator
  parseMarketIndex(document, INDEX_URL);

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(OUT_PATH, `${JSON.stringify(document, null, 2)}\n`, "utf8");

  // Clean up stale icons
  if (existsSync(ICONS_DIR)) {
    for (const file of readdirSync(ICONS_DIR)) {
      if (!usedIcons.has(file)) {
        rmSync(join(ICONS_DIR, file), { force: true });
      }
    }
  }

  console.log(`\nWrote ${OUT_PATH}`);
  console.log(`Index URL: ${INDEX_URL}`);
  console.log(`Validated ${plugins.length} plugin(s) against @deepseek-ai/dsh-plugin-market-index.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
