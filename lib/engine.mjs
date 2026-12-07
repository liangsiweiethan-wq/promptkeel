import path from "node:path";
import crypto from "node:crypto";
import { hostRoot, hostVersion, backupsDir, ensureDir, ensureNotSymlink, dshHome, VERSION } from "./paths.mjs";
import { diskFs, restorePackedAsar, unpackHostAsar } from "./asar.mjs";
import { PATCHES } from "./table.mjs";
import { log, defaultLogFile, setLogFile } from "./log.mjs";
import {
  sha256, readPatchTarget, satisfies, resolvePatch,
  normalizeFiles, replacementsOf, inspectPatch, dryRun,
} from "./engine-inspect.mjs";

export { satisfies, resolvePatch, normalizeFiles, replacementsOf, inspectPatch, dryRun };

function backupId() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

export function apply(patches = PATCHES, env = {}, options = {}) {
  setLogFile(defaultLogFile(env));
  const dfs = diskFs();
  let report = dryRun(patches, env);
  const blocking = report.patches.filter((p) => p.required && !["hit", "applied"].includes(p.status));
  if (blocking.length > 0) {
    log("apply.blocked", { ids: blocking.map((p) => p.id) }, "error");
    return { ok: false, reason: "preflight-failed", message: report.message, report };
  }

  if (!report.patches.some((p) => p.status === "hit")) {
    return { ok: true, skipped: "already-applied", message: "全部补丁已是已应用状态", id: null, dir: null, changed: [], manifest: null, report };
  }

  let unpacked = null;
  const needsUnpack = report.patches.some((p) => p.status === "hit" && p.files.some((f) => f.source === "asar"));
  if (needsUnpack) {
    if (options.unpack === false) {
      return { ok: false, reason: "asar-packed", message: "宿主仍在 app.asar 中，请先执行 dsh-forge unpack --yes", report };
    }
    try {
      unpacked = unpackHostAsar(env);
    } catch (error) {
      log("apply.unpack-error", { message: error.message }, "error");
      return { ok: false, reason: "unpack-failed", message: `解包 app.asar 失败：${error.message}`, report };
    }
    if (!unpacked.ok) {
      return { ok: false, reason: unpacked.reason || "unpack-failed", message: "解包 app.asar 失败", report };
    }
    log("apply.unpacked", { extracted: unpacked.extracted, appDir: unpacked.appDir });
    report = dryRun(patches, env);
    const postBlocking = report.patches.filter((p) => p.required && !["hit", "applied"].includes(p.status));
    if (postBlocking.length > 0) {
      const rollback = restorePackedAsar(unpacked, env);
      return {
        ok: false,
        reason: "post-unpack-preflight-failed",
        message: `解包后锚点校验失败：${postBlocking.map((p) => `${p.id}:${p.status}`).join(", ")}`,
        report,
        rollback,
      };
    }
  }

  const id = options.id || backupId();
  const root = options.backupRoot || backupsDir(env);
  const dir = path.join(root, id);
  if (dfs.existsSync(dir)) {
    const rollback = restorePackedAsar(unpacked, env);
    return { ok: false, reason: "backup-exists", report, dir, rollback };
  }
  const filesDir = ensureDir(path.join(dir, "files"));
  const manifest = {
    id,
    createdAt: new Date().toISOString(),
    forgeVersion: VERSION,
    hostRoot: hostRoot(env),
    dshHome: dshHome(env),
    hostVersion: report.version,
    unpackedAsar: unpacked?.asarBackup
      ? { appDir: unpacked.appDir, asarPath: unpacked.asarPath, asarBackup: unpacked.asarBackup }
      : null,
    files: [],
    patches: [],
  };

  const seen = new Map();
  for (const result of report.patches) {
    const rawPatch = patches.find((p) => p.id === result.id);
    if (!rawPatch) continue;
    const patch = resolvePatch(rawPatch, report.version);
    const changes = [];
    for (const f of result.files) {
      if (f.status !== "hit") continue;
      changes.push(f.abs);
      if (!seen.has(f.abs)) {
        const index = String(seen.size + 1).padStart(4, "0");
        const backupName = `${index}-${path.basename(f.abs)}`;
        const backupPath = path.join(filesDir, backupName);
        const bytes = dfs.readFileSync(f.abs);
        dfs.writeFileSync(backupPath, bytes);
        seen.set(f.abs, { backupName, sha256: sha256(bytes) });
        manifest.files.push({
          abs: f.abs,
          backup: backupName,
          sha256: sha256(bytes),
          size: bytes.length,
        });
      }
    }
    if (changes.length > 0) manifest.patches.push({ id: patch.id, files: changes });
  }

  dfs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));

  const fileEdits = new Map();
  for (const rawPatch of patches) {
    const patch = resolvePatch(rawPatch, report.version);
    const result = report.patches.find((r) => r.id === patch.id);
    if (!result || result.status !== "hit") continue;
    const reps = replacementsOf(patch);
    for (const f of result.files) {
      if (f.status !== "hit") continue;
      if (!fileEdits.has(f.abs)) fileEdits.set(f.abs, []);
      fileEdits.get(f.abs).push(...reps);
    }
  }

  const changed = [];
  const failed = [];
  for (const [abs, reps] of fileEdits.entries()) {
    let content = dfs.readFileSync(abs, "utf8");
    for (const r of reps) {
      content = content.split(r.find).join(r.replace);
    }
    try {
      ensureNotSymlink(abs, dfs);
      const tmp = `${abs}.dshforge.tmp`;
      dfs.writeFileSync(tmp, content);
      dfs.chmodSync(tmp, dfs.statSync(abs).mode);
      dfs.renameSync(tmp, abs);
      const patchedSha256 = sha256(dfs.readFileSync(abs));
      const entry = manifest.files.find((item) => item.abs === abs);
      if (entry) entry.patchedSha256 = patchedSha256;
      changed.push(abs);
    } catch (error) {
      failed.push({ file: abs, reason: "write-failed", message: error.message });
    }
  }

  if (failed.length > 0) {
    for (const abs of changed) {
      const entry = manifest.files.find((item) => item.abs === abs);
      if (!entry) continue;
      try {
        const backupPath = path.join(filesDir, entry.backup);
        if (dfs.existsSync(backupPath)) {
          const tmp = `${abs}.dshforge-rollback.tmp`;
          dfs.writeFileSync(tmp, dfs.readFileSync(backupPath));
          dfs.chmodSync(tmp, dfs.statSync(abs).mode);
          dfs.renameSync(tmp, abs);
        }
      } catch { /* best-effort rollback */ }
    }
    if (unpacked?.asarBackup) unpacked.rollback = restorePackedAsar(unpacked, env);
  }

  dfs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  log("apply.done", { id, changed: changed.length, failed: failed.length, patches: manifest.patches.length });
  return {
    ok: failed.length === 0,
    id,
    dir,
    changed,
    failed,
    unpacked,
    unpackedAsar: manifest.unpackedAsar,
    manifest,
    report,
    message: failed.length === 0
      ? `已应用 ${manifest.patches.length} 条补丁（备份 ${id}）`
      : `部分文件写入失败（${failed.length} 个），已自动回滚修改`,
  };
}

export function listBackups(root = backupsDir()) {
  const dfs = diskFs();
  if (!dfs.existsSync(root)) return [];
  return dfs.readdirSync(root)
    .filter((name) => dfs.existsSync(path.join(root, name, "manifest.json")))
    .sort()
    .reverse()
    .map((name) => {
      let manifest = {};
      try { manifest = JSON.parse(dfs.readFileSync(path.join(root, name, "manifest.json"), "utf8")); }
      catch { manifest = {}; }
      return {
        id: name,
        createdAt: manifest.createdAt || null,
        hostVersion: manifest.hostVersion || null,
        forgeVersion: manifest.forgeVersion || null,
        files: Array.isArray(manifest.files) ? manifest.files.length : 0,
        patches: Array.isArray(manifest.patches) ? manifest.patches.length : 0,
      };
    });
}

export function revert(env = {}, id = null, root = backupsDir(env), options = {}) {
  setLogFile(defaultLogFile(env));
  const dfs = diskFs();
  const backups = listBackups(root);
  const target = id ? backups.find((b) => b.id === id) : backups[0];
  if (!target) return { ok: false, reason: "no-backup" };
  const dir = path.join(root, target.id);
  let manifest;
  try { manifest = JSON.parse(dfs.readFileSync(path.join(dir, "manifest.json"), "utf8")); }
  catch { return { ok: false, reason: "manifest-unreadable", id: target.id }; }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    return { ok: false, reason: "empty-backup", id: target.id };
  }
  const currentVersion = hostVersion(hostRoot(env));
  if (manifest.hostVersion && currentVersion !== "unknown" && manifest.hostVersion !== currentVersion && !options.force) {
    return {
      ok: false,
      reason: "host-version-mismatch",
      id: target.id,
      backupVersion: manifest.hostVersion,
      hostVersion: currentVersion,
    };
  }
  const restored = [];
  const failed = [];
  for (const file of manifest.files) {
    const backupPath = path.join(dir, "files", file.backup);
    if (!dfs.existsSync(backupPath)) {
      failed.push({ file: file.abs, reason: "backup-missing" });
      continue;
    }
    const bytes = dfs.readFileSync(backupPath);
    if (sha256(bytes) !== file.sha256) {
      failed.push({ file: file.abs, reason: "backup-hash-mismatch" });
      continue;
    }
    if (!dfs.existsSync(path.dirname(file.abs))) {
      failed.push({ file: file.abs, reason: "target-dir-missing" });
      continue;
    }
    if (file.patchedSha256 && dfs.existsSync(file.abs) && !options.force) {
      const current = sha256(dfs.readFileSync(file.abs));
      if (current !== file.patchedSha256) {
        failed.push({ file: file.abs, reason: "target-modified-after-apply" });
        continue;
      }
    }
    try {
      ensureNotSymlink(file.abs, dfs);
    } catch (error) {
      failed.push({ file: file.abs, reason: "symlink-target", message: error.message });
      continue;
    }
    const tmp = `${file.abs}.dshforge-restore.tmp`;
    dfs.writeFileSync(tmp, bytes);
    if (dfs.existsSync(file.abs)) dfs.chmodSync(tmp, dfs.statSync(file.abs).mode);
    dfs.renameSync(tmp, file.abs);
    const now = sha256(dfs.readFileSync(file.abs));
    if (now !== file.sha256) failed.push({ file: file.abs, reason: "restore-hash-mismatch" });
    else restored.push(file.abs);
  }
  log("revert.done", { id: target.id, restored: restored.length, failed: failed.length });
  return {
    ok: failed.length === 0,
    id: target.id,
    restored,
    failed,
    message: failed.length === 0 ? `已从备份 ${target.id} 回滚 ${restored.length} 个文件` : `回滚部分失败（${failed.length} 个文件）`,
  };
}

export function upgrade(patches = PATCHES, env = {}, options = {}) {
  const root = options.backupRoot || backupsDir(env);
  const currentVersion = hostVersion(hostRoot(env));
  const backups = listBackups(root);
  const sameHostBackup = backups.find((b) => b.files > 0 && (!b.hostVersion || b.hostVersion === currentVersion));
  const initial = dryRun(patches, env);
  const hasApplied = initial.patches.some((p) => p.status === "applied" || p.status === "partial");

  if (options.dryRun) {
    return {
      ok: initial.ok,
      version: currentVersion,
      forgeVersion: VERSION,
      willRevert: Boolean(sameHostBackup && hasApplied) ? sameHostBackup.id : null,
      patches: initial.patches,
      message: initial.ok ? "升级预检通过" : "升级预检未通过",
    };
  }

  setLogFile(defaultLogFile(env));

  let revertedId = null;
  if (sameHostBackup && hasApplied) {
    const rev = revert(env, sameHostBackup.id, root);
    if (!rev.ok) return { ok: false, reason: `revert-failed:${rev.reason || "unknown"}`, revert: rev };
    revertedId = rev.id;
  }

  const applied = apply(patches, env, { ...options, backupRoot: root });
  log("upgrade.done", { ok: applied.ok, revertedId, appliedId: applied.id || null, hostVersion: currentVersion });
  return {
    ...applied,
    reverted: revertedId,
    hostVersion: currentVersion,
    forgeVersion: VERSION,
    message: applied.ok ? `已刷新补丁（${revertedId ? `先回滚 ${revertedId}，` : ""}新备份 ${applied.id || "无变更"}）` : applied.message,
  };
}

export function verifyApplied(patches = PATCHES, env = {}) {
  const results = patches.map((p) => {
    const result = inspectPatch(p, env);
    return { id: p.id, title: p.title, status: result.status, applied: result.status === "applied" };
  });
  return { ok: results.every((r) => r.applied), patches: results };
}

export function explain(id, env = {}) {
  const rawPatch = PATCHES.find((p) => p.id === id);
  if (!rawPatch) return null;
  const version = hostVersion(hostRoot(env));
  const patch = resolvePatch(rawPatch, version);
  const results = normalizeFiles(patch).map((file) => {
    const target = readPatchTarget(file, env);
    return {
      file,
      abs: target.abs,
      exists: target.exists,
      source: target.source,
      content: target.content,
      preview: target.exists ? target.content.slice(0, 2000) : null,
    };
  });
  return { patch, results };
}
