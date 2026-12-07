import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fail } from "./errors.mjs";
import { sha256 } from "./prompt.mjs";
import { getProvider } from "./provider.mjs";
import {
  randomId, sha256Bytes, readBytes, ensureNotSymlink, writeAtomic,
  mergeBlock, mergeJson, mergeToml, mergeYaml, mergeFile,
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

function previewFile(action) {
  ensureNotSymlink(action.path);
  const before = readBytes(action.path);
  const existing = before ? before.toString("utf8") : "";
  const next = mergeFile(existing, action);
  return {
    path: action.path,
    op: action.op,
    existed: before !== null,
    beforeSha: before ? sha256Bytes(before) : null,
    afterSha: sha256Bytes(Buffer.from(next)),
    changed: before === null || before.toString("utf8") !== next,
  };
}

function previewRecord(preview) {
  if (!preview || typeof preview !== "object") return null;
  if (preview.schema !== "forge.preview/v1") return { code: "preview-schema", message: `unsupported preview ${preview.schema || "(missing)"}` };
  if (!Array.isArray(preview.files)) return { code: "preview-files", message: "preview files must be an array" };
  return null;
}

/**
 * Compare a previously generated dry-run preview with the current files.
 * This is intentionally opt-in so existing callers that apply immediately
 * retain their behavior; callers that show a preview must pass it back.
 */
export function checkPreview(plan, preview) {
  const invalid = previewRecord(preview);
  if (invalid) return { ok: false, ...invalid, conflicts: [] };
  if (preview.planId !== plan.planId) {
    return {
      ok: false,
      code: "preview-plan-mismatch",
      message: `preview belongs to plan ${preview.planId || "(missing)"}, received ${plan.planId}`,
      conflicts: [],
    };
  }
  const conflicts = [];
  for (const expected of preview.files) {
    ensureNotSymlink(expected.path);
    const current = readBytes(expected.path);
    const currentSha = current ? sha256Bytes(current) : null;
    const currentExists = current !== null;
    if (currentExists !== Boolean(expected.existed) || currentSha !== (expected.beforeSha || null)) {
      conflicts.push({
        path: expected.path,
        reason: "modified-after-preview",
        expected: { existed: Boolean(expected.existed), beforeSha: expected.beforeSha || null },
        current: { existed: currentExists, beforeSha: currentSha },
      });
    }
  }
  return conflicts.length
    ? { ok: false, code: "preview-conflict", message: "refusing to overwrite files changed after preview", conflicts }
    : { ok: true, conflicts: [] };
}

const FILE_ACTION_OPS = ["write-file", "write-shim", "merge-block", "merge-json", "merge-toml", "merge-yaml"];

export function previewPlan(plan, { env = {} } = {}) {
  const fileActions = plan.actions.filter((a) => FILE_ACTION_OPS.includes(a.op));
  const patches = actionPatches(plan.actions);
  const provider = dshProvider(patches);
  const changes = fileActions.map(previewFile);
  return {
    ok: !(plan.budget && plan.budget.ok === false),
    dryRun: true,
    planId: plan.planId,
    changes,
    preview: {
      schema: "forge.preview/v1",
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
 * the first write; any failure restores every touched file.
 */
export function applyPlan(plan, { dryRun = false, env = {}, yes = false, preview = null } = {}) {
  const fileActions = plan.actions.filter((a) => FILE_ACTION_OPS.includes(a.op));
  const patches = actionPatches(plan.actions);
  const provider = dshProvider(patches);
  const previews = fileActions.map(previewFile);
  if (plan.budget && plan.budget.ok === false) {
    return { ok: false, reason: "budget-exceeded", planId: plan.planId, budget: plan.budget, changes: previews };
  }
  if (dryRun || !yes) {
    return {
      ok: true,
      dryRun: true,
      planId: plan.planId,
      changes: previews,
      preview: {
        schema: "forge.preview/v1",
        planId: plan.planId,
        createdAt: new Date().toISOString(),
        files: previews.map(({ path: file, op, existed, beforeSha, afterSha }) => ({ path: file, op, existed, beforeSha, afterSha })),
      },
      dsh: patches.length ? provider.preview(patches, env) : null,
      message: "preview only; pass the preview back to applyPlan to enforce SHA conflict checks",
    };
  }
  if (preview) {
    const checked = checkPreview(plan, preview);
    if (!checked.ok) return { ok: false, planId: plan.planId, ...checked };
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
    for (let i = 0; i < fileActions.length; i += 1) {
      const action = fileActions[i];
      const before = readBytes(action.path);
      const backup = path.join(dir, "files", `${String(i).padStart(3, "0")}.bak`);
      if (before !== null) {
        ensureNotSymlink(action.path);
        fs.writeFileSync(backup, before);
      }
      manifest.files.push({
        path: action.path,
        op: action.op,
        existed: before !== null,
        beforeSha: before ? sha256Bytes(before) : null,
        backup: before === null ? null : path.relative(dir, backup),
        afterSha: null,
      });
      touched.push(manifest.files[manifest.files.length - 1]);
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
    for (let i = 0; i < fileActions.length; i += 1) {
      const action = fileActions[i];
      const record = manifest.files[i];
      const before = record.existed ? fs.readFileSync(path.join(dir, record.backup)) : Buffer.alloc(0);
      const next = mergeFile(before.toString("utf8"), action);
      if (!record.existed && next.trim() === "") continue;
      const defaultMode = action.mode ?? (action.op === "write-shim" ? 0o755 : 0o644);
      const mode = record.existed
        ? ((fs.statSync(action.path).mode & 0o777) | (action.op === "write-shim" ? 0o755 : 0))
        : defaultMode;
      writeAtomic(action.path, Buffer.from(next), mode);
      record.afterSha = sha256Bytes(Buffer.from(next));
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
    for (const record of [...touched].reverse()) {
      try {
        if (record.existed) {
          const backup = path.join(dir, record.backup);
          if (fs.existsSync(backup)) {
            const mode = fs.existsSync(record.path) ? fs.statSync(record.path).mode & 0o777 : 0o644;
            writeAtomic(record.path, fs.readFileSync(backup), mode);
          }
        } else if (fs.existsSync(record.path)) {
          fs.unlinkSync(record.path);
        }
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

/** Revert one plan, checking every post-apply hash before touching any file. */
export function revertPlan(id, { force = false, env = {} } = {}) {
  const { manifest, dir } = readManifest(id, env);
  if (manifest.status !== "applied") fail("manifest-status", `plan ${id} is not applied`);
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
        writeAtomic(record.path, fs.readFileSync(path.join(dir, record.backup)), mode);
      }
      else if (fs.existsSync(record.path)) fs.unlinkSync(record.path);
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
  const { manifest } = readManifest(id, env);
  if (manifest.status !== "applied") return { ok: false, id, status: manifest.status, rows: [] };
  const rows = manifest.files.map((record) => {
    const exists = fs.existsSync(record.path);
    const current = exists ? sha256Bytes(fs.readFileSync(record.path)) : null;
    return { path: record.path, ok: exists && current === record.afterSha, current, expected: record.afterSha };
  });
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
