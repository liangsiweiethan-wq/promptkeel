import fs from "node:fs";
import path from "node:path";
import { fail } from "./errors.mjs";
import { sha256Bytes } from "./executor-merge.mjs";

// Only the ordinary files in a forge.manifest/v1 belong to this layer. Provider
// backups retain their own format and verification contracts.
function inspectBackup(dir, record, index) {
  if (record.existed === false && record.backup === null && record.beforeSha === null) {
    return { report: null };
  }
  const invalid = (reason) => ({ report: { ok: false, reason } });
  const name = String(index).padStart(3, "0") + ".bak";
  if (record.existed !== true || typeof record.backup !== "string"
      || record.backup.replaceAll("\\", "/") !== "files/" + name
      || typeof record.beforeSha !== "string" || !/^[a-f0-9]{64}$/.test(record.beforeSha)) {
    return invalid("backup-record-invalid");
  }
  try {
    const folder = path.join(dir, "files");
    const parent = fs.lstatSync(folder);
    if (parent.isSymbolicLink()) return invalid("backup-symlink");
    if (!parent.isDirectory()) return invalid("backup-not-file");
    const file = path.join(folder, name);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return invalid("backup-symlink");
    if (!stat.isFile()) return invalid("backup-not-file");
    const bytes = fs.readFileSync(file);
    if (sha256Bytes(bytes) !== record.beforeSha) return invalid("backup-modified");
    return { report: { ok: true }, bytes };
  } catch (error) {
    return invalid(error.code === "ENOENT" ? "backup-missing" : "backup-unreadable");
  }
}

/** Collect every original before writing anything. Never return bytes in a diagnostic. */
export function prepareRestore(dir, records) {
  const originals = new Map();
  const failures = [];
  records.forEach((record, index) => {
    const { report, bytes } = inspectBackup(dir, record, index);
    if (report?.ok === false) failures.push({ path: record.path, reason: report.reason });
    if (bytes !== undefined) originals.set(record, bytes);
  });
  if (failures.length) {
    fail("backup-invalid", "refusing to revert: original backup verification failed; no targets changed", { failures });
  }
  return originals;
}

/** Report the live file and its recovery copy independently, including a missing or empty target. */
export function verifyFile(dir, record, index) {
  const { report: backup } = inspectBackup(dir, record, index);
  const { path: file, afterSha: expected } = record;
  let current = null;
  let reason;
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) reason = "symlink-target";
    else if (!stat.isFile()) reason = "target-not-file";
    else {
      current = sha256Bytes(fs.readFileSync(file));
      if (current !== expected) reason = "modified-after-apply";
    }
  } catch (error) {
    // applyPlan skips an empty write to a previously absent destination.
    if (error.code !== "ENOENT") reason = "target-unreadable";
    else if (record.existed || expected !== null) reason = "missing";
  }
  return { path: file, ok: !reason && backup?.ok !== false, current, expected, backup,
    ...(reason ? { reason } : {}) };
}
