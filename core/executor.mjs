import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fail } from "./errors.mjs";
import { sha256 } from "./prompt.mjs";
import { getProvider } from "./provider.mjs";
import { FILE_OPS, PREVIEW_SCHEMA, stageFile, fileChanges, checkFilePreview } from "./executor-preview.mjs";
import { prepareRestore, verifyFile } from "./executor-integrity.mjs";
import {
  randomId, sha256Bytes, readBytes, ensureNotSymlink, writeAtomic,
  mergeBlock, mergeJson, mergeToml, mergeYaml,
} from "./executor-merge.mjs";

export { mergeBlock, mergeJson, mergeToml, mergeYaml };

export function defaultStateRoot(env = {}) {
  if (env.stateRoot) return path.resolve(env.stateRoot);
  if (process.env.PROMPTKEEL_STATE) return path.resolve(process.env.PROMPTKEEL_STATE);
  if (process.env.DSH_FORGE_KIT_STATE) return path.resolve(process.env.DSH_FORGE_KIT_STATE);
  if (process.env.DSH_FORGE_STATE) return path.resolve(process.env.DSH_FORGE_STATE);
  if (env.home) return path.resolve(env.home, ".promptkeel");
  if (process.env.XDG_STATE_HOME) return path.resolve(process.env.XDG_STATE_HOME, "promptkeel");
  return path.resolve(os.homedir(), ".promptkeel");
}

export function stateRoot(env = {}) {
  return defaultStateRoot(env);
}

function actionPatches(actions) {
  return actions.filter((action) => action.op === "dsh-patches");
}

function dshProvider(actions) {
  return actions.length ? getProvider("dsh.patches") : null;
}

/** Compare against the compiled plan, never against a path supplied by the preview. */
export function checkPreview(plan, preview) {
  return checkFilePreview(plan.planId, fileChanges(plan), preview);
}

export function previewPlan(plan, { env = {} } = {}) {
  const patches = actionPatches(plan.actions);
  const provider = dshProvider(patches);
  const changes = fileChanges(plan);
  return {
    ok: !(plan.budget && plan.budget.ok === false),
    dryRun: true,
    planId: plan.planId,
    changes,
    preview: {
      schema: PREVIEW_SCHEMA,
      planId: plan.planId,
      createdAt: new Date().toISOString(),
      files: changes.map(({ path: file, op, existed, beforeSha, afterSha }) => ({ path: file, op, existed, beforeSha, afterSha })),
    },
    dsh: patches.length ? provider.preview(patches, env) : null,
    message: "preview only; pass the preview back to applyPlan to enforce SHA conflict checks",
  };
}

/**
 * Apply a compiled plan transactionally. All file bytes are backed up before
 * the first target write; compensate only writes that still match our output.
 */
export function applyPlan(plan, { dryRun = false, env = {}, yes = false, preview = null } = {}) {
  if (plan.budget?.ok === false) {
    return { ok: false, reason: "budget-exceeded", planId: plan.planId, budget: plan.budget, changes: fileChanges(plan) };
  }
  if (dryRun || !yes) return previewPlan(plan, { env });
  const fileActions = plan.actions.filter((a) => FILE_OPS.has(a.op));
  const patches = actionPatches(plan.actions);
  const provider = dshProvider(patches);
  const staged = fileActions.map(stageFile);
  if (preview !== null) {
    const checked = checkFilePreview(plan.planId, staged.map((s) => s.row), preview);
    if (!checked.ok) return { ...checked, planId: plan.planId };
  }
  const root = stateRoot(env);
  const id = randomId();
  const dir = path.join(root, "plans", id);
  fs.mkdirSync(path.join(dir, "files"), { recursive: true });
  const manifest = {
    schema: "forge.manifest/v1",
    id,
    planId: plan.planId,
    profile: plan.profile.id,
    host: plan.profile.host,
    createdAt: new Date().toISOString(),
    files: [],
    dsh: null,
    status: "applying",
  };
  const touched = [];
  try {
    for (const [i, { before, row }] of staged.entries()) {
      const backup = row.existed ? path.join("files", String(i).padStart(3, "0") + ".bak") : null;
      if (backup) fs.writeFileSync(path.join(dir, backup), before);
      manifest.files.push({ ...row, backup });
    }
    let dshResult = null;
    if (patches.length) {
      dshResult = provider.apply(patches, env);
      if (!dshResult.ok) fail("dsh-apply", "DSH patch apply failed", { result: dshResult });
      manifest.dsh = {
        backupDir: dshResult.dir,
        hostRoot: dshResult.manifest?.hostRoot || env.hostRoot || null,
        dshHome: dshResult.manifest?.dshHome || env.dshHome || null,
        unpackedAsar: dshResult.unpackedAsar || null,
        patches: dshResult.patches || [],
        provider: provider.id,
      };
    }
    for (const [i, { before, after, row }] of staged.entries()) {
      const action = fileActions[i];
      ensureNotSymlink(row.path);
      const current = readBytes(row.path);
      if (current === null ? before !== null : before === null || !current.equals(before)) {
        fail("preview-conflict", "file changed during apply", { path: row.path });
      }
      if (after === null) continue;
      const oldMode = row.existed ? fs.statSync(row.path).mode & 0o777 : null;
      const mode = row.existed
        ? oldMode | (action.op === "write-shim" ? 0o755 : 0)
        : action.mode ?? (action.op === "write-shim" ? 0o755 : 0o644);
      if (row.beforeSha === row.afterSha && mode === oldMode) continue;
      writeAtomic(row.path, after, mode);
      touched.push({ row, before, oldMode });
    }
    manifest.status = "applied";
    writeAtomic(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    return { ok: true, dryRun: false, planId: plan.planId, id, dir, files: manifest.files, dsh: manifest.dsh };
  } catch (error) {
    const rollbackErrors = [];
    if (manifest.dsh?.backupDir) {
      try {
        const result = provider.revert(manifest.dsh, env, true);
        if (!result.ok) rollbackErrors.push(result);
      } catch (err) { rollbackErrors.push(err.message); }
    }
    // Preparing backups does not make a target ours to restore or remove.
    for (const { row, before, oldMode } of touched.reverse()) {
      try {
        ensureNotSymlink(row.path);
        const current = readBytes(row.path);
        if (current === null && !row.existed) continue;
        if (current === null || sha256Bytes(current) !== row.afterSha) {
          rollbackErrors.push({ path: row.path, reason: "modified-after-apply" });
        } else if (row.existed) writeAtomic(row.path, before, oldMode);
        else fs.unlinkSync(row.path);
      } catch (err) { rollbackErrors.push(err.message); }
    }
    return { ok: false, code: error.code || "apply-failed", error: error.message, details: error.details || {}, rollbackErrors };
  }
}

function readManifest(id, env = {}) {
  const root = stateRoot(env);
  const file = path.join(root, "plans", id, "manifest.json");
  if (!fs.existsSync(file)) fail("manifest-missing", `no plan manifest ${id}`);
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  if (manifest.schema !== "forge.manifest/v1") fail("manifest-schema", `unsupported manifest ${manifest.schema}`);
  return { manifest, dir: path.dirname(file) };
}

export function listPlans(env = {}) {
  const dir = path.join(stateRoot(env), "plans");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort().map((id) => {
    try {
      const { manifest } = readManifest(id, env);
      return { id, profile: manifest.profile, host: manifest.host, createdAt: manifest.createdAt, status: manifest.status, files: manifest.files.length };
    } catch (error) {
      return { id, invalid: error.message };
    }
  });
}

/** Revert one plan. Force may waive target drift, never original backup integrity. */
export function revertPlan(id, { force = false, env = {} } = {}) {
  const { manifest, dir } = readManifest(id, env);
  if (manifest.status !== "applied") fail("manifest-status", `plan ${id} is not applied`);
  const originals = prepareRestore(dir, manifest.files);
  const drift = [];
  for (const record of manifest.files) {
    let stat = null;
    try { stat = fs.lstatSync(record.path); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (!record.existed && !stat) continue;
    if (record.existed && !stat) {
      if (!force) drift.push({ path: record.path, reason: "missing" });
      continue;
    }
    if (stat.isSymbolicLink()) {
      drift.push({ path: record.path, reason: "symlink-target" });
      continue;
    }
    if (!stat.isFile()) {
      drift.push({ path: record.path, reason: "target-not-file" });
      continue;
    }
    if (!record.existed && record.afterSha === null) {
      drift.push({ path: record.path, reason: "never-written" });
      continue;
    }
    const current = sha256Bytes(fs.readFileSync(record.path));
    if (record.afterSha && current !== record.afterSha && !force) drift.push({ path: record.path, reason: "modified-after-apply" });
  }
  if (drift.length) fail("target-modified", "refusing to overwrite files changed after apply", { drift });
  const errors = [];
  for (const record of [...manifest.files].reverse()) {
    try {
      if (fs.existsSync(record.path) && fs.lstatSync(record.path).isSymbolicLink()) {
        throw new Error(`refusing to revert through symlink: ${record.path}`);
      }
      if (record.existed) {
        const mode = fs.existsSync(record.path) ? fs.statSync(record.path).mode & 0o777 : (record.op === "write-shim" ? 0o755 : 0o644);
        writeAtomic(record.path, originals.get(record), mode);
      }
      else if (record.afterSha !== null && fs.existsSync(record.path)) fs.unlinkSync(record.path);
    } catch (error) { errors.push({ path: record.path, error: error.message }); }
  }
  if (manifest.dsh?.backupDir) {
    const result = getProvider(manifest.dsh.provider || "dsh.patches").revert(manifest.dsh, env, force);
    if (!result.ok) errors.push({ dsh: result });
  }
  manifest.status = "reverted";
  manifest.revertedAt = new Date().toISOString();
  writeAtomic(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return errors.length ? { ok: false, id, errors } : { ok: true, id, reverted: manifest.files.length + (manifest.dsh ? 1 : 0) };
}

export function verifyPlan(id, env = {}) {
  const { manifest, dir } = readManifest(id, env);
  if (manifest.status !== "applied") return { ok: false, id, status: manifest.status, rows: [] };
  const rows = manifest.files.map((record, index) => verifyFile(dir, record, index));
  if (manifest.dsh?.patches?.length) {
    const result = getProvider(manifest.dsh.provider || "dsh.patches").verify(manifest.dsh, env);
    rows.push({ dsh: true, ok: result.ok, patches: result.patches });
  }
  return { ok: rows.every((row) => row.ok), id, status: manifest.status, rows };
}

/** Verify a compiled plan's internal hashes without touching the host. */
export function verifyCompiled(plan) {
  const rows = [];
  if (!plan?.prompt?.text) rows.push({ ok: false, check: "prompt", reason: "missing prompt text" });
  else rows.push({ ok: sha256(plan.prompt.text) === plan.prompt.sha256, check: "prompt-sha256" });
  if (!plan?.planId) rows.push({ ok: false, check: "plan-id", reason: "missing" });
  if (!Array.isArray(plan?.actions) || plan.actions.length === 0) rows.push({ ok: false, check: "actions", reason: "empty plan" });
  return { ok: rows.every((row) => row.ok), planId: plan?.planId || null, rows };
}

/** Verify an applied plan by reading current target bytes. */
export function verifyApplied(planId, env = {}) {
  return verifyPlan(planId, env);
}
