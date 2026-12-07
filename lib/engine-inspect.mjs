import crypto from "node:crypto";
import { targetPath, hostRoot, hostVersion } from "./paths.mjs";
import { diskFs, readHostFileFromAsar } from "./asar.mjs";
import { PATCHES } from "./table.mjs";

export function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function parseVersion(v) {
  const m = String(v ?? "").trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  const pre = m[4] !== undefined ? m[4].split(".") : null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre,
    hasPre: pre !== null,
  };
}

function cmpPreIdent(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) {
    const na = Number(a);
    const nb = Number(b);
    return na === nb ? 0 : na < nb ? -1 : 1;
  }
  if (aNum !== bNum) return aNum ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

function cmpVersion(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (!a.hasPre && !b.hasPre) return 0;
  if (!a.hasPre) return 1;
  if (!b.hasPre) return -1;
  const len = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i += 1) {
    const d = cmpPreIdent(a.pre[i], b.pre[i]);
    if (d !== 0) return d;
  }
  return a.pre.length === b.pre.length ? 0 : a.pre.length < b.pre.length ? -1 : 1;
}

export function satisfies(version, range) {
  const v = parseVersion(version);
  if (!v) return false;
  for (const part of String(range).trim().split(/\s+/)) {
    if (!part) continue;
    const m = part.match(/^(>=|<=|>|<|=)?\s*([0-9A-Za-z.+\-]+)$/);
    if (!m) return false;
    const op = m[1] || "=";
    const target = parseVersion(m[2]);
    if (!target) return false;
    // In semver, "<0.3.0" excludes "0.3.0-rc.1" as well as "0.3.0".
    if (op === "<" && !target.hasPre && v.major === target.major && v.minor === target.minor && v.patch === target.patch) {
      return false;
    }
    const d = cmpVersion(v, target);
    if (op === ">=" && d < 0) return false;
    if (op === "<=" && d > 0) return false;
    if (op === ">" && d <= 0) return false;
    if (op === "<" && d >= 0) return false;
    if (op === "=" && d !== 0) return false;
  }
  return true;
}

export function resolvePatch(patch, version) {
  if (Array.isArray(patch.variants) && patch.variants.length > 0) {
    const matched = patch.variants.find((v) => !v.versions || satisfies(version, v.versions));
    if (!matched) return { ...patch, unsupported: true };
    return { ...patch, ...matched };
  }
  if (patch.versions && !satisfies(version, patch.versions)) {
    return { ...patch, unsupported: true };
  }
  return patch;
}

export function normalizeFiles(patch) {
  return Array.isArray(patch.file) ? patch.file : [patch.file];
}

export function replacementsOf(patch) {
  if (Array.isArray(patch.replacements)) return patch.replacements;
  return [{ find: patch.find, replace: patch.replace }];
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function isUserDataFile(file) {
  const raw = String(file || "");
  return raw.startsWith("profiles/") || raw.startsWith(".agent-presets/");
}

export function readPatchTarget(file, env = {}) {
  const abs = targetPath(file, env);
  const dfs = diskFs();
  if (dfs.existsSync(abs)) {
    return { abs, exists: true, source: "disk", content: dfs.readFileSync(abs, "utf8") };
  }
  if (!isUserDataFile(file)) {
    const fromAsar = readHostFileFromAsar(hostRoot(env), file, "utf8");
    if (fromAsar !== null) {
      return { abs, exists: true, source: "asar", content: fromAsar };
    }
  }
  return { abs, exists: false, source: null, content: null };
}

export function inspectPatch(rawPatch, env = {}) {
  const version = hostVersion(hostRoot(env));
  const patch = resolvePatch(rawPatch, version);
  const base = {
    id: patch.id,
    title: patch.title,
    kind: patch.kind,
    required: patch.required !== false,
    versions: patch.versions,
    why: patch.why,
    hostVersion: version,
    files: [],
    matches: 0,
  };

  if (patch.unsupported) {
    return { ...base, status: "unsupported" };
  }

  let sawHit = false;
  let anyMissing = false;
  let anyMiss = false;

  for (const file of normalizeFiles(patch)) {
    const target = readPatchTarget(file, env);
    if (!target.exists) {
      anyMissing = true;
      base.files.push({ file, abs: target.abs, status: "missing", matches: 0, source: null });
      continue;
    }
    const content = target.content;
    const replacements = replacementsOf(patch);
    const counts = replacements.map((r) => countOccurrences(content, r.find));
    const applied = Boolean(patch.marker) && content.includes(patch.marker) && counts.every((n) => n === 0);
    const matches = counts.length ? Math.min(...counts) : 0;
    let status;
    if (counts.some((n) => n > 1)) status = "ambiguous";
    else if (applied) status = "applied";
    else if (counts.every((n) => n === 1)) status = "hit";
    else if (counts.some((n) => n > 0)) status = "partial";
    else status = "miss";
    if (status === "hit") sawHit = true;
    if (status === "miss") anyMiss = true;
    base.files.push({
      file,
      abs: target.abs,
      status,
      source: target.source,
      matches: status === "ambiguous" ? Math.max(...counts) : matches,
    });
  }

  base.matches = base.files.reduce((sum, f) => sum + (f.matches || 0), 0);
  const states = base.files.map((f) => f.status);
  if (states.includes("ambiguous")) base.status = "ambiguous";
  else if (states.length > 0 && states.every((s) => s === "applied")) base.status = "applied";
  else if (states.length > 0 && states.every((s) => s === "missing")) base.status = "missing";
  else if (states.every((s) => s === "applied" || s === "hit") && states.includes("hit")) base.status = "hit";
  else if (states.includes("applied")) base.status = "partial";
  else if (sawHit && (anyMiss || anyMissing || states.includes("partial"))) base.status = "partial";
  else if (states.includes("partial")) base.status = "partial";
  else if (sawHit) base.status = "hit";
  else if (anyMissing) base.status = "missing";
  else base.status = "miss";
  return base;
}

export function dryRun(patches = PATCHES, env = {}) {
  const results = patches.map((p) => inspectPatch(p, env));
  const ok = results.every((r) => !r.required || r.status === "hit" || r.status === "applied");
  const ready = results.filter((r) => r.status === "hit" || r.status === "applied").length;
  const bad = results.filter((r) => r.required && !["hit", "applied"].includes(r.status)).map((r) => `${r.id}:${r.status}`);
  return {
    ok,
    reason: ok ? null : `preflight-failed (${bad.join(", ")})`,
    message: ok ? `预检通过：${ready}/${results.length} 条就绪` : `预检未通过：${bad.join(", ")}`,
    version: hostVersion(hostRoot(env)),
    patches: results,
  };
}
