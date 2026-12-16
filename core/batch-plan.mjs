import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DSH_PATCH_IDS } from "./contract.mjs";
import { verifyCompiled, previewPlan } from "./executor.mjs";
import { sha256 } from "./prompt.mjs";
import { FILE_OPS, PREVIEW_SCHEMA, compareFiles } from "./executor-preview.mjs";

export { FILE_OPS, PREVIEW_SCHEMA };
export const BATCH_SCHEMA = "forge.batch/v1";

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function errorRecord(error) {
  return {
    code: error?.code || "compile-failed",
    error: error?.message || String(error),
    details: error?.details || {},
  };
}

export function entryKey(entry) {
  const profile = entry?.profile || {};
  const model = entry?.model || {};
  return `${profile.id || ""}\u0000${model.id || ""}\u0000${entry?.mode || ""}`;
}

function canonicalPath(action, target = {}) {
  const scope = target.scope || action.scope || "project";
  const declared = target.path ?? action.path ?? null;
  // User/project paths are already machine-independent declarations. Absolute
  // paths are represented by a digest so they do not leak into batch IDs.
  const value = scope === "absolute" && declared !== null
    ? `sha256:${sha256(String(declared))}`
    : declared;
  return { scope, path: value };
}

function targetForAction(profile, action, index) {
  const targets = Array.isArray(profile?.targets)
    ? profile.targets
    : Array.isArray(profile?.__batchTargets) ? profile.__batchTargets : [];
  const candidates = targets.filter((target) => target.kind === action.kind);
  const target = candidates.find((candidate) => {
    const scope = candidate.scope || "project";
    if (scope !== (action.scope || "project")) return false;
    if (candidate.path === action.path || candidate.path === action.pathDeclared) return true;
    // compile() resolves project/user paths, while profile metadata retains
    // the declaration. A suffix match recovers that metadata without making
    // absolute paths part of the canonical batch identity.
    return typeof candidate.path === "string" && typeof action.path === "string"
      && action.path.endsWith(`${path.sep}${candidate.path.replace(/^[/\\]+/, "")}`);
  }) || targets[index] || {};
  return target;
}

function actionSignature(action, target = {}) {
  const base = {
    op: action.op || null,
    kind: action.kind || null,
    owner: target.owner || action.owner || "dsh-forge",
    blockId: target.blockId || action.blockId || null,
    provider: action.provider || (action.op === "dsh-patches" ? "dsh.patches" : "core.files"),
  };
  if (action.op === "write-file" || action.op === "merge-block") base.content = action.content ?? null;
  if (action.op === "write-shim") {
    base.shim = target.binary || target.promptPath || target.args || target.env
      ? {
          binary: target.binary || null,
          promptScope: target.promptScope || target.scope || "project",
          promptPath: target.promptPath || null,
          env: target.env || {},
          args: target.args || [],
          note: target.note || null,
        }
      : String(action.content ?? "").replace(/^DSH_FORGE_PROMPT=.*$/m, "DSH_FORGE_PROMPT=<scope-resolved>");
  }
  if (action.op === "merge-json" || action.op === "merge-toml" || action.op === "merge-yaml") base.value = action.value ?? null;
  if (action.op === "dsh-patches") base.patches = action.patches === "all" ? "all" : [...(action.patches || [])].sort();
  return stableJson(base);
}

function actionTarget(plan, action, index) {
  const target = targetForAction(plan, action, index);
  const loc = canonicalPath(action, target);
  const isPromptOnly = action.op === "prompt-only" || action.kind === "prompt-only";
  const key = isPromptOnly
    ? null
    : `${loc.scope}:${loc.path ?? action.kind ?? action.op}`;
  const owner = target.owner || action.owner || "dsh-forge";
  const blockId = target.blockId || action.blockId || null;
  return {
    key,
    scope: loc.scope,
    path: loc.path,
    kind: action.kind || null,
    op: action.op || null,
    owner,
    blockId,
    provider: action.provider || (action.op === "dsh-patches" ? "dsh.patches" : "core.files"),
    signature: actionSignature(action, target),
    actionIndex: index,
  };
}

function validateAction(action) {
  if (!action || typeof action !== "object") return { code: "action-invalid", message: "plan action must be an object" };
  if (FILE_OPS.has(action.op) || action.op === "prompt-only") return null;
  if (action.op === "dsh-patches") {
    if (action.provider && action.provider !== "dsh.patches") {
      return { code: "provider-unsupported", message: `unsupported provider ${action.provider}` };
    }
    if (action.patches !== "all" && (!Array.isArray(action.patches) || action.patches.some((id) => !DSH_PATCH_IDS.has(id)))) {
      return { code: "provider-unsupported", message: "DSH patch action contains an unknown patch" };
    }
    return null;
  }
  return { code: "provider-unsupported", message: `unsupported plan action ${action.op || "(missing)"}` };
}

export function normalisePlans(batch) {
  if (!batch || typeof batch !== "object" || batch.schema !== BATCH_SCHEMA || !Array.isArray(batch.plans)) {
    return { error: { code: "batch-schema", message: `batch must have schema ${BATCH_SCHEMA} and plans[]` } };
  }
  const errors = [];
  const ids = new Set();
  for (const plan of batch.plans) {
    if (!plan || plan.schema !== "forge.plan/v1" || !Array.isArray(plan.actions)) {
      errors.push({ code: "plan-schema", message: "batch contains an unsupported plan" });
      continue;
    }
    if (ids.has(plan.planId)) errors.push({ code: "batch-duplicate-plan", message: "each batch plan ID must be unique" });
    ids.add(plan.planId);
    if (plan.budget?.ok === false) errors.push({ code: "budget-exceeded", message: "a batch plan exceeds its budget" });
    const verify = verifyCompiled(plan);
    if (!verify.ok) errors.push({ code: "plan-invalid", message: "compiled plan failed verification", details: verify });
    for (const action of plan.actions) {
      const invalid = validateAction(action);
      if (invalid) errors.push(invalid);
    }
  }
  return { plans: batch.plans, errors };
}

export function makeTargetEntries(plans, existingTargets = []) {
  const entries = [];
  const serialized = new Map(existingTargets
    .filter((target) => target && target.planId !== undefined && target.actionIndex !== undefined)
    .map((target) => [`${target.planId}\u0000${target.actionIndex}`, target]));
  for (let planOrdinal = 0; planOrdinal < plans.length; planOrdinal += 1) {
    const plan = plans[planOrdinal];
    for (let index = 0; index < plan.actions.length; index += 1) {
      const action = plan.actions[index];
      const target = actionTarget(plan, action, index);
      const persisted = serialized.get(`${plan.planId}\u0000${index}`);
      const canonical = persisted
        ? { ...target, key: persisted.key || target.key, scope: persisted.scope || target.scope, path: persisted.path ?? target.path, kind: persisted.kind || target.kind, op: persisted.op || target.op, owner: persisted.owner || target.owner, blockId: persisted.blockId ?? target.blockId, provider: persisted.provider || target.provider, signature: persisted.signature || target.signature }
        : target;
      if (!canonical.key) continue;
      entries.push({ ...canonical, planId: plan.planId, planOrdinal, plan, action });
    }
  }
  // A caller-provided target list is useful for a serialized batch where
  // profile target metadata is no longer present. It is advisory only.
  if (existingTargets.length && entries.length === 0) {
    for (const target of existingTargets) {
      if (target?.key) entries.push({ ...target, planId: target.planId });
    }
  }
  return entries;
}

export function resolveConflicts(entries) {
  const byKey = new Map();
  const conflicts = [];
  for (const entry of entries) {
    const prior = byKey.get(entry.key);
    if (!prior) {
      byKey.set(entry.key, entry);
      continue;
    }
    if (prior.signature !== entry.signature) {
      conflicts.push({
        code: "batch-target-conflict",
        key: entry.key,
        target: { scope: entry.scope, path: entry.path, owner: entry.owner, blockId: entry.blockId },
        first: { planId: prior.planId, op: prior.op, signature: prior.signature },
        second: { planId: entry.planId, op: entry.op, signature: entry.signature },
      });
    }
  }
  return { byKey, conflicts };
}

function sortPlans(plans) {
  return [...plans].sort((a, b) => String(a.planId || "").localeCompare(String(b.planId || "")));
}

export function clonePlansForApply(plans, winnerByKey, persistedTargets = []) {
  const serializedTargets = new Map();
  for (const target of persistedTargets) {
    if (target?.planId !== undefined && target?.actionIndex !== undefined) {
      serializedTargets.set(`${target.planId}\u0000${target.actionIndex}`, target);
    }
  }
  return sortPlans(plans).map((plan) => {
    const actions = plan.actions.filter((action, index) => {
      const persisted = serializedTargets.get(`${plan.planId}\u0000${index}`);
      const target = persisted
        ? { ...actionTarget(plan, action, index), key: persisted.key || actionTarget(plan, action, index).key }
        : actionTarget(plan, action, index);
      const winner = winnerByKey.get(target.key);
      return !target.key || winner?.plan === plan && winner?.action === action;
    });
    return { ...plan, actions };
  });
}

export function previewFilesFromPlans(plans, env) {
  const files = [];
  const planPreviews = [];
  for (const plan of plans) {
    const result = previewPlan(plan, { env });
    const listed = result.preview?.files || [];
    planPreviews.push({ planId: plan.planId, files: listed });
    for (const item of listed) files.push({ ...item, planId: plan.planId });
  }
  return {
    schema: PREVIEW_SCHEMA,
    batchId: null,
    createdAt: new Date().toISOString(),
    plans: planPreviews,
    files,
  };
}

export function checkBatchPreview(batch, plans, preview, generated) {
  if (preview == null) return { ok: true, conflicts: [] };
  const invalid = (code, message) => ({ ok: false, code, message, conflicts: [] });
  if (preview.schema !== PREVIEW_SCHEMA) return invalid("preview-schema", "expected forge.preview/v1");
  if (preview.batchId !== undefined && preview.batchId !== batch.batchId) {
    return invalid("preview-batch-mismatch", "preview belongs to another batch");
  }
  // Preserve both historical wire formats. When both are supplied, neither
  // may cover up missing or stale entries in the other.
  const current = generated ?? previewFilesFromPlans(plans, {});
  const conflicts = [];
  if (preview.files !== undefined) {
    if (!Array.isArray(preview.files)) return invalid("preview-files", "expected files[]");
    conflicts.push(...compareFiles(current.files, preview.files));
  }
  if (preview.plans !== undefined) {
    if (!Array.isArray(preview.plans)) return invalid("preview-files", "expected plans[]");
    const groups = new Map(current.plans.map((p) => [p.planId, p.files]));
    for (const group of preview.plans) {
      const files = groups.get(group?.planId);
      if (!files || !Array.isArray(group.files)) {
        conflicts.push({ reason: "invalid-preview-group" });
        continue;
      }
      groups.delete(group.planId);
      for (const issue of compareFiles(files, group.files)) conflicts.push({ planId: group.planId, ...issue });
    }
    for (const planId of groups.keys()) conflicts.push({ planId, reason: "missing-preview-group" });
  } else if (preview.files === undefined) return invalid("preview-files", "expected files[] or plans[]");
  return conflicts.length
    ? { ok: false, code: "preview-conflict", message: "batch differs from preview; review a fresh preview", conflicts }
    : { ok: true, conflicts: [] };
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  try { fs.renameSync(tmp, file); }
  catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function acquireLock(root, batchId) {
  const dir = path.join(root, "batches");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${batchId}.lock`);
  let fd;
  try {
    fd = fs.openSync(file, "wx");
    fs.writeFileSync(fd, `${JSON.stringify({ batchId, pid: process.pid, createdAt: new Date().toISOString() })}\n`);
    fs.closeSync(fd);
    return file;
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(file); } catch {}
    }
    if (error.code === "EEXIST") return null;
    throw error;
  }
}

export function targetManifest(entries, planResults) {
  const resultByPlan = new Map(planResults.map((result) => [result.planId, result]));
  return [...new Map(entries.map((entry) => [entry.key, entry])).values()].sort((a, b) => a.key.localeCompare(b.key)).map((entry) => {
    const plan = resultByPlan.get(entry.planId);
    const record = plan?.files?.find((file) => file.path === entry.action.path);
    return {
      scope: entry.scope,
      path: entry.action.path,
      kind: entry.kind,
      owner: entry.owner,
      blockId: entry.blockId,
      planId: entry.planId,
      beforeSha: record?.beforeSha || null,
      afterSha: record?.afterSha || null,
    };
  });
}
