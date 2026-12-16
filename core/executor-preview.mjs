import { ensureNotSymlink, readBytes, mergeFile, sha256Bytes } from "./executor-merge.mjs";

export const FILE_OPS = new Set(["write-file", "write-shim", "merge-block", "merge-json", "merge-toml", "merge-yaml"]);
export const PREVIEW_SCHEMA = "forge.preview/v1";

// A staged item stays inside the executor. Only its row may appear in reports.
export function stageFile(action) {
  const { path, op } = action;
  ensureNotSymlink(path);
  const before = readBytes(path);
  const next = mergeFile(before?.toString("utf8") ?? "", action);
  const after = before === null && !next.trim() ? null : Buffer.from(next);
  const beforeSha = before === null ? null : sha256Bytes(before);
  const afterSha = after === null ? null : sha256Bytes(after);
  return { before, after, row: { path, op, existed: before !== null, beforeSha, afterSha } };
}

export function fileChanges(plan) {
  return plan.actions.filter((a) => FILE_OPS.has(a.op)).map((action) => {
    const { row } = stageFile(action);
    return { ...row, changed: row.beforeSha !== row.afterSha };
  });
}

// Index only the actual, compiled targets. A saved path must never direct I/O.
// Both the flat and grouped batch representations use this same comparison.
export function compareFiles(current, saved) {
  const expected = new Map();
  const conflicts = [];
  for (const row of current) {
    if (expected.has(row.path)) conflicts.push({ path: row.path, reason: "duplicate-target" });
    expected.set(row.path, row);
  }
  const seen = new Set();
  for (const item of saved) {
    if (typeof item?.path !== "string" || !item.path) {
      conflicts.push({ reason: "invalid-preview-entry" });
      continue;
    }
    const { path } = item;
    const row = expected.get(path);
    if (seen.has(path)) conflicts.push({ path, reason: "duplicate-preview" });
    else if (!row) conflicts.push({ path, reason: "unexpected-preview-target" });
    else if (row.planId !== undefined && item.planId !== undefined && row.planId !== item.planId) {
      conflicts.push({ path, planId: row.planId, reason: "plan-mismatch" });
    } else if (item.op !== row.op) conflicts.push({ path, reason: "operation-mismatch" });
    else if (item.existed !== row.existed || item.beforeSha !== row.beforeSha) {
      conflicts.push({ path, reason: "modified-after-preview",
        current: { existed: row.existed, beforeSha: row.beforeSha } });
    } else if (item.afterSha !== row.afterSha) conflicts.push({ path, reason: "result-mismatch" });
    seen.add(path);
  }
  for (const { path } of current) {
    if (!seen.has(path)) conflicts.push({ path, reason: "missing-preview" });
  }
  return conflicts;
}

export function checkFilePreview(planId, rows, preview) {
  const invalid = (code, message) => ({ ok: false, code, message, conflicts: [] });
  if (preview?.schema !== PREVIEW_SCHEMA) return invalid("preview-schema", "expected forge.preview/v1");
  if (!Array.isArray(preview.files)) return invalid("preview-files", "preview files must be an array");
  if (preview.planId !== planId) return invalid("preview-plan-mismatch", "preview belongs to another plan");
  const conflicts = compareFiles(rows, preview.files);
  return conflicts.length
    ? { ok: false, code: "preview-conflict", message: "file targets or contents differ; review a fresh preview", conflicts }
    : { ok: true, conflicts: [] };
}
