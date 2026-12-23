import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const scriptSrc = path.resolve(import.meta.dirname, "../scripts/privacy-scan.sh");
const ALLOWED_EMAIL = ["277657358+liangsiweiethan-wq", "users.noreply.github.com"].join("@");
const PERSONAL_EMAIL = ["author", "example.com"].join("@");
const GITHUB_NOREPLY = ["noreply", "github.com"].join("@");

function git(cwd, args, env = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      ...env,
    },
  }).trim();
}

function makeFixtureRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pk-privacy-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.copyFileSync(scriptSrc, path.join(dir, "scripts", "privacy-scan.sh"));
  fs.writeFileSync(path.join(dir, "README.md"), "clean fixture\n");
  git(dir, ["init", "-b", "main"]);
  return dir;
}

function commitAs(cwd, file, content, message, { authorName = "author", authorEmail, committerName = "author", committerEmail = authorEmail, date = "2026-12-20T00:00:00Z" }) {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, ["add", "--", file]);
  git(cwd, ["commit", "-m", message], {
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: committerName,
    GIT_COMMITTER_EMAIL: committerEmail,
    GIT_COMMITTER_DATE: date,
  });
  return git(cwd, ["rev-parse", "HEAD"]);
}

function createSyntheticMerge(cwd, baseSha, headSha, { authorEmail = PERSONAL_EMAIL, committerName = "GitHub", committerEmail = GITHUB_NOREPLY, message = `Merge ${headSha} into ${baseSha}` } = {}) {
  const tree = git(cwd, ["rev-parse", `${headSha}^{tree}`]);
  const sha = git(cwd, ["commit-tree", tree, "-p", baseSha, "-p", headSha, "-m", message], {
    GIT_AUTHOR_NAME: "author",
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_AUTHOR_DATE: "2026-12-20T01:00:00Z",
    GIT_COMMITTER_NAME: committerName,
    GIT_COMMITTER_EMAIL: committerEmail,
    GIT_COMMITTER_DATE: "2026-12-20T01:00:00Z",
  });
  git(cwd, ["checkout", "--detach", sha]);
  return sha;
}

function runScan(cwd, eventName) {
  const env = { ...process.env };
  if (eventName === undefined) delete env.GITHUB_EVENT_NAME;
  else env.GITHUB_EVENT_NAME = eventName;
  return spawnSync("bash", ["scripts/privacy-scan.sh", "--history"], {
    cwd,
    encoding: "utf8",
    env,
    timeout: 8000,
  });
}

test("history scan accepts allowed noreply identity and rejects personal email", (t) => {
  const repo = makeFixtureRepo(t);
  commitAs(repo, "a.txt", "ok\n", "init", { authorEmail: ALLOWED_EMAIL });
  const pass = runScan(repo, "push");
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.match(pass.stdout, /privacy: clean/);

  commitAs(repo, "b.txt", "bad\n", "personal email", { authorEmail: PERSONAL_EMAIL });
  const fail = runScan(repo, "push");
  assert.equal(fail.status, 1);
  assert.match(fail.stdout, /commit identity not allowed/);
  assert.ok(fail.stdout.includes(PERSONAL_EMAIL));
});

test("history scan skips only GitHub synthetic HEAD merge commit on pull_request", (t) => {
  const repo = makeFixtureRepo(t);
  const baseSha = commitAs(repo, "README.md", "base\n", "base commit", { authorEmail: ALLOWED_EMAIL });
  git(repo, ["checkout", "-b", "feature"]);
  const headSha = commitAs(repo, "feature.txt", "change\n", "feature commit", { authorEmail: ALLOWED_EMAIL });
  createSyntheticMerge(repo, baseSha, headSha);

  const prPass = runScan(repo, "pull_request");
  assert.equal(prPass.status, 0, prPass.stdout + prPass.stderr);
  assert.match(prPass.stdout, /privacy: clean/);

  const pushFail = runScan(repo, "push");
  assert.equal(pushFail.status, 1);
  assert.ok(pushFail.stdout.includes(PERSONAL_EMAIL));

  const localFail = runScan(repo, undefined);
  assert.equal(localFail.status, 1);
  assert.ok(localFail.stdout.includes(PERSONAL_EMAIL));
});

test("history scan still catches personal email inside PR branch commits", (t) => {
  const repo = makeFixtureRepo(t);
  const baseSha = commitAs(repo, "README.md", "base\n", "base commit", { authorEmail: ALLOWED_EMAIL });
  git(repo, ["checkout", "-b", "feature"]);
  const headSha = commitAs(repo, "feature.txt", "change\n", "feature commit", { authorEmail: PERSONAL_EMAIL });
  createSyntheticMerge(repo, baseSha, headSha, { authorEmail: ALLOWED_EMAIL });

  const prFail = runScan(repo, "pull_request");
  assert.equal(prFail.status, 1);
  assert.ok(prFail.stdout.includes(PERSONAL_EMAIL));
});

test("history scan does not skip non-synthetic or non-HEAD merge commits on pull_request", (t) => {
  const repo = makeFixtureRepo(t);
  const baseSha = commitAs(repo, "README.md", "base\n", "base commit", { authorEmail: ALLOWED_EMAIL });
  git(repo, ["checkout", "-b", "feature"]);
  const headSha = commitAs(repo, "feature.txt", "change\n", "feature commit", { authorEmail: ALLOWED_EMAIL });
  createSyntheticMerge(repo, baseSha, headSha, { message: "Merge pull request #3 from owner/feature" });

  const webMergeFail = runScan(repo, "pull_request");
  assert.equal(webMergeFail.status, 1);
  assert.ok(webMergeFail.stdout.includes(PERSONAL_EMAIL));

  const repo2 = makeFixtureRepo(t);
  const base2 = commitAs(repo2, "README.md", "base\n", "base commit", { authorEmail: ALLOWED_EMAIL });
  git(repo2, ["checkout", "-b", "feature"]);
  const head2 = commitAs(repo2, "feature.txt", "change\n", "feature commit", { authorEmail: ALLOWED_EMAIL });
  createSyntheticMerge(repo2, base2, head2);
  commitAs(repo2, "after.txt", "more\n", "follow-up", { authorEmail: ALLOWED_EMAIL });

  const nonHeadFail = runScan(repo2, "pull_request");
  assert.equal(nonHeadFail.status, 1);
  assert.ok(nonHeadFail.stdout.includes(PERSONAL_EMAIL));
});

test("history scan fails when synthetic PR merge parents are absent (shallow clone)", (t) => {
  const repo = makeFixtureRepo(t);
  const baseSha = commitAs(repo, "README.md", "base\n", "base commit", { authorEmail: ALLOWED_EMAIL });
  git(repo, ["checkout", "-b", "feature"]);
  const headSha = commitAs(repo, "feature.txt", "change\n", "feature commit", { authorEmail: ALLOWED_EMAIL });
  const mergeSha = createSyntheticMerge(repo, baseSha, headSha);
  git(repo, ["update-ref", "refs/heads/pr-merge", mergeSha]);

  const shallow = fs.mkdtempSync(path.join(os.tmpdir(), "pk-privacy-shallow-"));
  t.after(() => fs.rmSync(shallow, { recursive: true, force: true }));
  execFileSync("git", ["clone", "--depth", "1", "--branch", "pr-merge", `file://${repo}`, shallow], { encoding: "utf8" });
  fs.mkdirSync(path.join(shallow, "scripts"), { recursive: true });
  fs.copyFileSync(scriptSrc, path.join(shallow, "scripts", "privacy-scan.sh"));

  const shallowFail = runScan(shallow, "pull_request");
  assert.equal(shallowFail.status, 1, shallowFail.stdout + shallowFail.stderr);
  assert.ok(shallowFail.stdout.includes(PERSONAL_EMAIL), shallowFail.stdout);
});
