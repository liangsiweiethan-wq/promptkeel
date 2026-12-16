import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadModel, loadProfile } from "../core/contract.mjs";
import { compile } from "../core/compile.mjs";
import { applyPlan, checkPreview, previewPlan, revertPlan, verifyPlan } from "../core/executor.mjs";
import { compileMany, applyBatch } from "../core/batch.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "keel-preview-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), projectRoot = path.join(root, "project");
  const env = { stateRoot: path.join(root, "state") };
  for (const dir of [home, projectRoot]) fs.mkdirSync(dir);
  const entry = (id) => ({ profile: loadProfile(id), model: loadModel("gpt"), context: { projectRoot, home } });
  const { profile, model, context } = entry("codex");
  const plan = compile(profile, model, context);
  const preview = previewPlan(plan).preview;
  const cli = (command, args, project = projectRoot) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../bin/promptkeel.js", import.meta.url)), command,
    "--profile", "codex", "--home", home, "--project", project, "--state", env.stateRoot, ...args,
  ], { encoding: "utf8", env: { ...process.env, HOME: home, DSH_HOME: path.join(home, ".dsh") } });
  const untouched = () => {
    assert.deepEqual(fs.readdirSync(projectRoot), []);
    assert.equal(fs.existsSync(path.join(env.stateRoot, "plans")), false);
  };
  return { root, projectRoot, entry, env, plan, preview, cli, untouched };
}

test("CLI: a portable plan ID cannot transfer a saved preview to a second workspace", (t) => {
  const { root, cli, untouched } = fixture(t);
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  const args = ["--preview", path.join(root, "preview.json"), "--json"];
  const first = cli("apply", [...args, "--dry-run"], other);
  assert.equal(first.status, 0);
  const next = cli("apply", [...args, "--yes"]);
  assert.equal(next.status, 1);
  const blocked = JSON.parse(next.stdout);
  assert.equal(blocked.planId, JSON.parse(first.stdout).planId);
  assert.equal(blocked.code, "preview-conflict");
  assert.ok(blocked.conflicts.some((c) => c.reason === "missing-preview"));
  assert.deepEqual(fs.readdirSync(other), []);
  untouched();
});

test("CLI: invalid preview files never degrade to an immediate apply", (t) => {
  const { root, cli, untouched } = fixture(t);
  const file = path.join(root, "preview.json");
  for (const payload of ["null", "false", "{unreadable-fixture"]) {
    fs.writeFileSync(file, payload);
    const run = cli("apply", ["--yes", "--json", "--preview", file]);
    assert.equal(run.status, 1);
    assert.equal(JSON.parse(run.stdout).code, "preview-invalid");
    assert.doesNotMatch(run.stdout, /unreadable-fixture/);
    untouched();
  }
});

for (const [reason, edit] of [
  ["missing-preview", (p) => p.files.pop()],
  ["duplicate-preview", (p) => p.files.push(p.files[0])],
  ["unexpected-preview-target", (p, root) => p.files.push({ ...p.files[0], path: root })],
  ["operation-mismatch", (p) => { p.files[0].op = "other"; }],
  ["result-mismatch", (p) => { p.files[0].afterSha = "a".repeat(64); }],
  ["invalid-preview-entry", (p) => { p.files[0] = null; }],
]) {
  test("single-plan preflight rejects " + reason + " before any writes", (t) => {
    const { plan, env, preview, root, untouched } = fixture(t);
    edit(preview, root);
    for (const result of [checkPreview(plan, preview), applyPlan(plan, { env, preview, yes: true })]) {
      assert.equal(result.code, "preview-conflict");
      assert.ok(result.conflicts.some((c) => c.reason === reason));
    }
    untouched();
  });
}

test("a changed generator cannot emit unreviewed output under the same plan ID", (t) => {
  const { plan, env, preview, untouched } = fixture(t);
  plan.actions.find((a) => a.op === "write-file").content += "different generator output";
  const result = applyPlan(plan, { env, preview, yes: true });
  assert.equal(result.conflicts[0].reason, "result-mismatch");
  assert.doesNotMatch(JSON.stringify(result), /different generator output/);
  untouched();
});

test("file order is immaterial; a skipped empty write agrees with its manifest", (t) => {
  const { plan, env, root } = fixture(t);
  plan.actions.push({ op: "write-file", path: path.join(root, "blank"), content: " \n" });
  const { changes, preview } = previewPlan(plan);
  assert.equal(changes.at(-1).changed, false);
  assert.equal(changes.at(-1).afterSha, null);
  preview.files.reverse();
  const result = applyPlan(plan, { env, preview, yes: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.files.map((f) => f.afterSha), changes.map((f) => f.afterSha));
  assert.equal(verifyPlan(result.id, env).ok, true);
  assert.equal(revertPlan(result.id, { env }).ok, true);
});

test("diff is read-only, hides file contents and signals changed, clean and error states", (t) => {
  const { cli, projectRoot, env } = fixture(t);
  const file = path.join(projectRoot, "AGENTS.md");
  fs.writeFileSync(file, "personal-fixture-text");
  const before = cli("diff", ["--json"]);
  assert.equal(before.status, 2);
  assert.deepEqual(JSON.parse(before.stdout).summary, { create: 3, modify: 1, unchanged: 0 });
  assert.doesNotMatch(before.stdout, /personal-fixture-text|beforeSha|afterSha/);
  const plain = cli("diff", []);
  assert.match(plain.stdout, /modify\s+AGENTS\.md/);
  assert.doesNotMatch(plain.stdout, /personal-fixture-text/);
  assert.equal(fs.readFileSync(file, "utf8"), "personal-fixture-text");
  assert.deepEqual(fs.readdirSync(projectRoot), ["AGENTS.md"]);
  assert.equal(fs.existsSync(env.stateRoot), false);
  assert.equal(cli("diff", ["--yes"]).status, 1);
  const applied = JSON.parse(cli("apply", ["--yes", "--json"]).stdout);
  const after = cli("diff", ["--json"]);
  assert.equal(after.status, 0);
  assert.equal(JSON.parse(after.stdout).summary.unchanged, 4);
  assert.equal(revertPlan(applied.id, { env }).ok, true);
  assert.equal(fs.readFileSync(file, "utf8"), "personal-fixture-text");
});

function batchFixture(t) {
  const f = fixture(t);
  const batch = compileMany([f.entry("codex"), f.entry("cursor")]);
  const { preview } = applyBatch(batch, { env: f.env, dryRun: true });
  const run = () => applyBatch(batch, { env: f.env, preview, yes: true, allowExperimental: true });
  const lock = path.join(f.env.stateRoot, "batches", batch.batchId + ".lock");
  return { ...f, batch, preview, run, lock };
}

for (const [name, edit] of [
  ["missing grouped target", (p) => p.plans.at(-1).files.pop()],
  ["duplicate flat target", (p) => p.files.push(p.files[0])],
  ["different resulting hash", (p) => { p.files.at(-1).afterSha = null; }],
  ["different operation", (p) => { p.plans[0].files[0].op = "other"; }],
  ["unknown group", (p) => p.plans.push({ planId: "unknown", files: [] })],
]) {
  test("batch rejects " + name + " before starting the first subplan", (t) => {
    const { preview, run, lock, untouched } = batchFixture(t);
    edit(preview);
    assert.equal(run().code, "preview-conflict");
    assert.equal(fs.existsSync(lock), false);
    untouched();
  });
}

for (const format of ["grouped", "flat", "legacy-flat"]) {
  test("batch accepts complete " + format + " previews and permits verified rollback", (t) => {
    const { env, preview, run, projectRoot } = batchFixture(t);
    if (format === "grouped") delete preview.files;
    else delete preview.plans;
    if (format === "legacy-flat") for (const row of preview.files) delete row.planId;
    const result = run();
    assert.equal(result.ok, true);
    for (const sub of result.plans) {
      assert.equal(verifyPlan(sub.id, env).ok, true);
      assert.equal(revertPlan(sub.id, { env }).ok, true);
    }
    assert.equal(fs.existsSync(path.join(projectRoot, "AGENTS.md")), false);
    assert.equal(fs.existsSync(path.join(projectRoot, ".cursorrules")), false);
  });
}

test("replay and invalid manifests release their lock, never somebody else's", (t) => {
  const { lock, run } = batchFixture(t);
  const first = run();
  assert.equal(first.ok, true);
  for (let i = 0; i < 2; i++) {
    assert.equal(run().code, "batch-replay");
    assert.equal(fs.existsSync(lock), false);
  }
  fs.writeFileSync(path.join(first.dir, "manifest.json"), "{");
  assert.equal(run().code, "batch-manifest-invalid");
  assert.equal(fs.existsSync(lock), false);
  fs.writeFileSync(lock, "other");
  assert.equal(run().code, "batch-locked");
  assert.equal(fs.readFileSync(lock, "utf8"), "other");
});

test("CLI never saves a dry-run preview over a plan target", (t) => {
  const { cli, projectRoot } = fixture(t);
  const target = path.join(projectRoot, "AGENTS.md");
  fs.writeFileSync(target, "keep these notes");
  const run = cli("apply", ["--dry-run", "--json", "--preview", target]);
  assert.equal(run.status, 1);
  assert.equal(JSON.parse(run.stdout).code, "preview-target-conflict");
  assert.equal(fs.readFileSync(target, "utf8"), "keep these notes");
});

test("no-op apply leaves existing files in place", (t) => {
  const { plan, env } = fixture(t);
  const first = applyPlan(plan, { yes: true, env });
  const snapshot = () => first.files.map((f) => fs.statSync(f.path).ino);
  const original = snapshot();
  const { changes, preview } = previewPlan(plan);
  assert.ok(changes.every((c) => !c.changed));
  const result = applyPlan(plan, { yes: true, env, preview });
  assert.equal(result.ok, true);
  assert.deepEqual(snapshot(), original);
  assert.equal(verifyPlan(result.id, env).ok, true);
});

test("a concurrent edit stops apply; compensation restores only completed writes", (t) => {
  const { plan, env, projectRoot } = fixture(t);
  const first = path.join(projectRoot, "first"), later = path.join(projectRoot, "later");
  fs.writeFileSync(first, "original");
  plan.actions = [first, later].map((file) => ({ op: "write-file", path: file, content: "new" }));
  const { preview } = previewPlan(plan);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dest) => {
    rename(src, dest);
    if (dest === first) fs.writeFileSync(later, "user edit");
  });
  const result = applyPlan(plan, { yes: true, env, preview });
  assert.equal(result.code, "preview-conflict");
  assert.deepEqual(result.rollbackErrors, []);
  assert.equal(fs.readFileSync(first, "utf8"), "original");
  assert.equal(fs.readFileSync(later, "utf8"), "user edit");
});

test("batch preview rejects ambiguous plan IDs or over-budget plans up front", (t) => {
  const { batch, env, untouched } = batchFixture(t);
  const duplicate = { ...batch, plans: [...batch.plans, batch.plans[0]] };
  assert.equal(applyBatch(duplicate, { dryRun: true, env }).code, "batch-duplicate-plan");
  batch.plans.at(-1).budget.ok = false;
  assert.equal(applyBatch(batch, { dryRun: true, env }).code, "budget-exceeded");
  untouched();
});

test("batch manifest I/O failure compensates already applied plans and releases its lock", (t) => {
  const { env, run, projectRoot, lock } = batchFixture(t);
  const rename = fs.renameSync;
  let writes = 0;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (dest.startsWith(path.join(env.stateRoot, "batches")) && ++writes === 2) {
      throw Object.assign(new Error("fixture manifest failure"), { code: "EIO" });
    }
    return rename(src, dest);
  });
  const result = run();
  assert.equal(result.code, "EIO");
  assert.deepEqual(result.rollbackErrors, []);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(path.join(projectRoot, ".cursorrules")), false);
  assert.equal(fs.existsSync(path.join(projectRoot, "AGENTS.md")), false);
  const plans = fs.readdirSync(path.join(env.stateRoot, "plans"));
  assert.equal(plans.length, 1);
  assert.equal(verifyPlan(plans[0], env).status, "reverted");
});

test("multi-workspace batches cannot silently collapse identical plan IDs", (t) => {
  const { entry, root, untouched } = fixture(t);
  const first = entry("codex"), second = entry("codex");
  second.context.projectRoot = path.join(root, "project-2");
  const result = compileMany([first, second]);
  assert.equal(result.ok, false);
  assert.equal(result.code, "batch-duplicate-plan");
  untouched();
});

test("diff refuses native or virtual targets and never echoes invalid JSON fragments", (t) => {
  const { cli, projectRoot, env } = fixture(t);
  for (const profile of ["generic", "dsh"]) {
    const run = cli("diff", ["--forge-profile", profile, "--json"]);
    assert.equal(run.status, 1);
    assert.equal(JSON.parse(run.stdout).code, "diff-unsupported");
  }
  fs.writeFileSync(path.join(projectRoot, "opencode.json"), "private-fixture-invalid-json");
  const run = cli("diff", ["--forge-profile", "opencode", "--json"]);
  assert.equal(run.status, 1);
  assert.equal(JSON.parse(run.stdout).code, "json-invalid");
  assert.doesNotMatch(run.stdout, /private-fixture/);
  assert.equal(fs.existsSync(env.stateRoot), false);
});

test("Workbench counts only changed bytes and never applies an outdated selection", async () => {
  const { runInNewContext } = await import("node:vm");
  const elements = [];
  function element() {
    const node = {
      addEventListener(event, handler) { this[event] = handler; },
      appendChild() {}, setAttribute() {}, remove() {}, focus() {},
    };
    elements.push(node);
    return node;
  }
  const apply = element(), profile = element();
  profile.value = "codex";
  const ids = { "forge-workbench-root": element(), "wb-apply-btn": apply, "wb-profile": profile };
  const document = {
    querySelector() {}, querySelectorAll: () => [], getElementById: (id) => ids[id],
    createElement: element, body: element(),
  };
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    return { ok: true, text: () => JSON.stringify({
      plan: { profile: { id: "codex" }, actions: [], delivery: { grade: "fixture" } },
      preview: { changes: [{ changed: true }, { changed: false }], preview: {} },
    }) };
  };
  const source = fs.readFileSync(new URL("../ui/workbench.js", import.meta.url), "utf8");
  runInNewContext(source, { document, fetch, setTimeout() {}, clearTimeout() {} });
  const pending = apply.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(elements.some((node) => node.textContent?.includes("1 of 2 files")));
  profile.value = "opencode";
  elements.find((node) => node.textContent === "Apply Plan").click();
  await pending;
  assert.equal(calls.includes("/api/apply-plan"), false);
  assert.ok(elements.some((node) => node.textContent?.includes("Options changed")));
});
