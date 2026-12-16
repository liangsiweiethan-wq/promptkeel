import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyPlan, revertPlan, verifyPlan } from "../core/executor.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "promptkeel-restore-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { stateRoot: path.join(root, "state") };
  const paths = ["one", "two", "new"].map((name) => path.join(root, name));
  const original = [Buffer.from([0, 255, 10, 65]), Buffer.alloc(0)];
  original.forEach((bytes, i) => fs.writeFileSync(paths[i], bytes));
  const plan = {
    profile: { id: "fixture", host: "generic" }, planId: "fixture",
    actions: paths.map((file, i) => ({ path: file, op: "write-file", content: "updated-" + i })),
  };
  const applied = applyPlan(plan, { yes: true, env });
  assert.equal(applied.ok, true);
  const { id, dir, files } = applied;
  const manifest = path.join(dir, "manifest.json");
  const backup = (i) => path.join(dir, files[i].backup);
  const snapshot = () => [...paths, manifest].map((file) => fs.readFileSync(file));
  return { env, id, paths, manifest, original, backup, snapshot };
}

test("verified rollback restores original bytes including an empty file and removes only new files", (t) => {
  const { env, id, paths, original, snapshot } = fixture(t);
  const before = snapshot();
  const result = verifyPlan(id, env);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows.map((row) => row.backup?.ok ?? null), [true, true, null]);
  assert.deepEqual(snapshot(), before);
  assert.equal(revertPlan(id, { env }).ok, true);
  original.forEach((bytes, i) => assert.deepEqual(fs.readFileSync(paths[i]), bytes));
  assert.equal(fs.existsSync(paths[2]), false);
  assert.equal(verifyPlan(id, env).status, "reverted");
});

for (const [reason, damage] of [
  ["backup-modified", (f) => fs.writeFileSync(f.backup(0), "damaged bytes")],
  ["backup-missing", (f) => fs.unlinkSync(f.backup(0))],
  ["backup-not-file", (f) => { fs.unlinkSync(f.backup(0)); fs.mkdirSync(f.backup(0)); }],
  ["backup-symlink", (f) => { fs.unlinkSync(f.backup(0)); fs.symlinkSync(f.backup(1), f.backup(0)); }],
  ["backup-record-invalid", (f) => {
    const record = JSON.parse(fs.readFileSync(f.manifest, "utf8"));
    record.files[0].beforeSha = null;
    fs.writeFileSync(f.manifest, JSON.stringify(record));
  }],
]) {
  test(reason + ": verification explains failure and rollback leaves every target untouched even with force", (t) => {
    const f = fixture(t);
    damage(f);
    const before = f.snapshot();
    const result = verifyPlan(f.id, f.env);
    assert.equal(result.ok, false);
    assert.equal(result.rows[0].current, result.rows[0].expected, "the target itself has not drifted");
    assert.equal(result.rows[0].backup.reason, reason);
    assert.equal(result.rows[0].ok, false);
    assert.equal(result.rows[1].ok, true);
    assert.equal(JSON.stringify(result).includes("damaged bytes"), false);
    for (const force of [false, true]) {
      assert.throws(() => revertPlan(f.id, { env: f.env, force }), (error) =>
        error.code === "backup-invalid" && error.details.failures[0].reason === reason);
      assert.deepEqual(f.snapshot(), before, "no partial rollback or misleading status");
    }
  });
}

test("one verification reports all broken backups as well as changed targets", (t) => {
  const f = fixture(t);
  fs.unlinkSync(f.backup(0));
  fs.writeFileSync(f.backup(1), "not empty");
  fs.writeFileSync(f.paths[2], "unrelated edit");
  const result = verifyPlan(f.id, f.env);
  assert.equal(result.ok, false);
  assert.deepEqual(result.rows.map((row) => row.backup?.reason ?? row.reason),
    ["backup-missing", "backup-modified", "modified-after-apply"]);
  assert.throws(() => revertPlan(f.id, { env: f.env, force: true }), (error) =>
    error.code === "backup-invalid" && error.details.failures.length === 2);
});

test("a skipped empty write never acquires ownership of a user's later file", (t) => {
  const f = fixture(t);
  const file = path.join(path.dirname(f.paths[0]), "skipped");
  const applied = applyPlan({
    profile: { id: "skipped", host: "generic" }, planId: "skipped",
    actions: [{ path: file, op: "write-file", content: "" }],
  }, { yes: true, env: f.env });
  assert.equal(applied.ok, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(verifyPlan(applied.id, f.env).ok, true);
  fs.writeFileSync(file, "created by user");
  assert.equal(verifyPlan(applied.id, f.env).ok, false);
  assert.throws(() => revertPlan(applied.id, { env: f.env, force: true }),
    (error) => error.code === "target-modified" && error.details.drift[0].reason === "never-written");
  assert.equal(fs.readFileSync(file, "utf8"), "created by user");
});

test("target drift is separate from backup failure and does not hide the remaining rows", (t) => {
  const f = fixture(t);
  fs.unlinkSync(f.paths[0]);
  fs.mkdirSync(f.paths[0]);
  fs.unlinkSync(f.paths[1]);
  const result = verifyPlan(f.id, f.env);
  assert.equal(result.ok, false);
  assert.equal(result.rows[0].reason, "target-not-file");
  assert.equal(result.rows[1].reason, "missing");
  assert.equal(result.rows[0].backup.ok, true);
  assert.equal(result.rows[1].backup.ok, true);
  assert.equal(result.rows[2].ok, true);
  assert.throws(() => revertPlan(f.id, { env: f.env, force: true }),
    (error) => error.code === "target-modified");
  assert.equal(fs.readFileSync(f.paths[2], "utf8"), "updated-2");
});

test("CLI and compatibility alias return nonzero JSON without exposing backup contents", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.backup(0), "private fixture text");
  const before = f.snapshot();
  for (const bin of ["promptkeel", "dsh-forge"]) {
    const cli = fileURLToPath(new URL("../bin/" + bin + ".js", import.meta.url));
    for (const command of ["verify-plan", "revert-plan"]) {
      const args = [cli, command, f.id, "--state", f.env.stateRoot, "--json"];
      if (command === "revert-plan") args.push("--force");
      const run = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.equal(run.status, 1, run.stderr);
      assert.equal(run.stdout.includes("private fixture text"), false);
      const result = JSON.parse(run.stdout);
      assert.equal(result.ok, false);
      if (command === "verify-plan") assert.equal(result.rows[0].backup.reason, "backup-modified");
      else assert.equal(result.code, "backup-invalid");
      assert.deepEqual(f.snapshot(), before);
    }
  }
});
