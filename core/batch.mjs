import fs from "node:fs";
import path from "node:path";
import { compile } from "./compile.mjs";
import { applyPlan, revertPlan, stateRoot } from "./executor.mjs";
import { sha256 } from "./prompt.mjs";
import {
  BATCH_SCHEMA, PREVIEW_SCHEMA, stableJson, errorRecord, entryKey,
  normalisePlans, makeTargetEntries, resolveConflicts, clonePlansForApply,
  previewFilesFromPlans, checkBatchPreview, writeJsonAtomic, acquireLock, targetManifest,
} from "./batch-plan.mjs";

/** Compile deterministic, conflict-checked plans for several profiles. */
export function compileMany(inputs, options = {}) {
  if (!Array.isArray(inputs)) return { schema: BATCH_SCHEMA, support: "experimental", ok: false, code: "batch-input", error: "compileMany expects an array", plans: [], targets: [], conflicts: [] };
  const ordered = inputs.map((entry, index) => ({ entry: entry || {}, index })).sort((a, b) => entryKey(a.entry).localeCompare(entryKey(b.entry)) || a.index - b.index);
  const plans = [];
  const errors = [];
  for (const { entry } of ordered) {
    const required = entry.required !== false;
    try {
      const context = entry.context && typeof entry.context === "object" ? entry.context : {};
      const plan = compile(entry.profile, entry.model, { ...options, ...context, mode: entry.mode ?? context.mode ?? options.mode ?? null });
      // Keep source target metadata available to this in-memory batch without
      // changing the serialized forge.plan/v1 shape.
      Object.defineProperty(plan, "__batchTargets", { value: entry.profile?.targets || [], enumerable: false });
      plans.push(plan);
    } catch (error) {
      const record = { ...errorRecord(error), profile: entry.profile?.id || null, model: entry.model?.id || null, required };
      errors.push(record);
      if (required) {
        return { schema: BATCH_SCHEMA, support: "experimental", ok: false, code: record.code, error: record.error, errors, plans, targets: [], conflicts: [] };
      }
    }
  }
  if (new Set(plans.map((plan) => plan.planId)).size !== plans.length) {
    return {
      schema: BATCH_SCHEMA, support: "experimental", ok: false, code: "batch-duplicate-plan",
      error: "plan IDs must be unique; split identical plans for different workspaces into separate batches",
      errors, plans, targets: [], conflicts: [],
    };
  }
  const entries = makeTargetEntries(plans);
  const { byKey, conflicts } = resolveConflicts(entries);
  const canonicalTargets = [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key)).map((target) => ({
    key: target.key,
    scope: target.scope,
    path: target.path,
    kind: target.kind,
    op: target.op,
    owner: target.owner,
    blockId: target.blockId,
    provider: target.provider,
    planId: target.planId,
    actionIndex: target.actionIndex,
    signature: target.signature,
  }));
  const batchId = sha256(stableJson({
    schema: BATCH_SCHEMA,
    plans: plans.map((plan) => plan.planId).sort(),
    targets: canonicalTargets.map(({ key, scope, path: targetPath, kind, op, owner, blockId, provider, signature }) => ({ key, scope, path: targetPath, kind, op, owner, blockId, provider, signature })),
  })).slice(0, 16);
  if (conflicts.length) {
    return { schema: BATCH_SCHEMA, support: "experimental", runtimeActivation: "NOT_COVERED", batchId, ok: false, code: "batch-target-conflict", error: "batch contains conflicting targets", errors, plans, targets: canonicalTargets, conflicts };
  }
  return {
    schema: BATCH_SCHEMA,
    support: "experimental",
    runtimeActivation: "NOT_COVERED",
    warnings: ["batch apply is experimental and requires an explicit allowExperimental opt-in"],
    batchId,
    ok: errors.length === 0,
    errors,
    plans,
    targets: canonicalTargets,
    conflicts,
  };
}

/** Apply a batch through existing per-plan transaction and rollback primitives. */
export function applyBatch(batch, { dryRun = false, yes = false, allowExperimental = false, reapply = false, env = {}, preview = null } = {}) {
  const normalised = normalisePlans(batch);
  if (normalised.error) return { ok: false, ...normalised.error, rollbackErrors: [] };
  if (normalised.errors.length) return { ok: false, code: normalised.errors[0].code, error: normalised.errors[0].message, errors: normalised.errors, rollbackErrors: [] };
  if (batch.ok === false || batch.conflicts?.length) return { ok: false, code: batch.code || "batch-target-conflict", error: batch.error || "batch contains conflicts", conflicts: batch.conflicts || [], rollbackErrors: [] };
  if (!batch.batchId || typeof batch.batchId !== "string") return { ok: false, code: "batch-id", error: "batchId is required", rollbackErrors: [] };
  if (!dryRun && !allowExperimental) {
    return { ok: false, code: "experimental-disabled", error: "batch apply is experimental; pass allowExperimental:true explicitly", rollbackErrors: [] };
  }
  if (!dryRun && !preview) {
    return { ok: false, code: "preview-required", error: "batch apply requires a persisted preview", rollbackErrors: [] };
  }
  const serializedTargets = Array.isArray(batch.targets) ? batch.targets : [];
  const serializedPlans = batch.plans.some((plan) => !Object.prototype.hasOwnProperty.call(plan, "__batchTargets"));
  if (serializedPlans && serializedTargets.length === 0) {
    return { ok: false, code: "batch-target-metadata", error: "serialized batch is missing target metadata", rollbackErrors: [] };
  }
  const entries = makeTargetEntries(batch.plans, batch.targets || []);
  const { byKey, conflicts } = resolveConflicts(entries);
  if (conflicts.length) return { ok: false, code: "batch-target-conflict", error: "batch contains conflicting targets", conflicts, rollbackErrors: [] };
  const plans = clonePlansForApply(batch.plans, byKey, serializedTargets);
  const root = stateRoot(env);
  const storageKey = sha256(stableJson(plans.map((plan) => ({ planId: plan.planId, paths: plan.actions.map((action) => action.path || null) })))).slice(0, 12);
  let lock = null;
  if (!dryRun && yes) {
    try { lock = acquireLock(root, batch.batchId); }
    catch (error) { return { ok: false, code: error.code || "batch-lock", error: error.message, rollbackErrors: [] }; }
    if (!lock) return { ok: false, code: "batch-locked", error: `batch ${batch.batchId} is already active`, rollbackErrors: [] };
  }
  try {
    const batchDir = path.join(root, "batches", batch.batchId, storageKey);
    const manifestPath = path.join(batchDir, "manifest.json");
    if (!reapply && fs.existsSync(manifestPath)) {
      try {
        const prior = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        if (["applying", "applied"].includes(prior.status)) {
          return { ok: false, code: "batch-replay", error: `batch ${batch.batchId} is already ${prior.status}`, rollbackErrors: [] };
        }
      } catch (error) {
        return { ok: false, code: "batch-manifest-invalid", error: error.message, rollbackErrors: [] };
      }
    }
    const manifest = {
      schema: "forge.batch-manifest/v1",
      batchId: batch.batchId,
      storageKey,
      support: "experimental",
      status: "preview",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      plans: plans.map((plan) => ({ planId: plan.planId, profile: plan.profile?.id || null, host: plan.profile?.host || null, executionId: null })),
      targets: [],
      rollback: { attempted: false, errors: [] },
    };
    let generated;
    try { generated = previewFilesFromPlans(plans, env); }
    catch (error) { return { ok: false, batchId: batch.batchId, ...errorRecord(error), rollbackErrors: [] }; }
    generated.batchId = batch.batchId;
    const checked = checkBatchPreview(batch, plans, preview, generated);
    if (!checked.ok) return { ok: false, batchId: batch.batchId, ...checked, rollbackErrors: [] };
    if (dryRun || !yes) {
      return { ok: true, dryRun: true, batchId: batch.batchId, plans: plans.map((plan) => ({ planId: plan.planId })), preview: generated, changes: generated.files, conflicts: [] };
    }
    const applied = [];
    function persist(status) {
      manifest.status = status;
      manifest.updatedAt = new Date().toISOString();
      writeJsonAtomic(manifestPath, manifest);
    }
    function compensate(failure) {
      const rollbackErrors = [...(failure.rollbackErrors || [])];
      for (const done of [...applied].reverse()) {
        try {
          const reverted = revertPlan(done.id, { env });
          if (!reverted.ok) rollbackErrors.push(reverted);
        } catch (error) { rollbackErrors.push(errorRecord(error)); }
      }
      manifest.rollback = { attempted: true, errors: rollbackErrors };
      try { persist(rollbackErrors.length ? "rollback-failed" : "reverted"); }
      catch (error) { rollbackErrors.push(errorRecord(error)); }
      return {
        ok: false, code: failure.code || "batch-apply-failed",
        error: failure.error || failure.message || "batch plan failed",
        details: failure.details || {}, batchId: batch.batchId, rollbackErrors,
      };
    }
    try { persist("applying"); }
    catch (error) { return { ok: false, batchId: batch.batchId, ...errorRecord(error), rollbackErrors: [] }; }
    try {
      for (const [i, plan] of plans.entries()) {
        // Recheck the approved snapshot inside each transaction, including
        // when the caller supplied only the legacy flat preview.
        const planPreview = { schema: PREVIEW_SCHEMA, ...generated.plans[i] };
        const result = applyPlan(plan, { yes: true, env, preview: planPreview });
        if (!result.ok) return compensate(result);
        applied.push(result);
        manifest.plans[i].executionId = result.id;
        manifest.targets = targetManifest([...byKey.values()], applied);
        persist("applying");
      }
      persist("applied");
      return { ok: true, dryRun: false, batchId: batch.batchId, id: batch.batchId, dir: batchDir, plans: applied, targets: manifest.targets };
    } catch (error) {
      return compensate(errorRecord(error));
    }
  } finally {
    if (lock) {
      try { fs.unlinkSync(lock); } catch {}
    }
  }
}
