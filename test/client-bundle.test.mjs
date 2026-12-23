import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const builder = new URL("../scripts/build-client.mjs", import.meta.url);
const checkWithoutWriting = `
import fs from "node:fs";
const read = fs.readFileSync;
fs.readFileSync = function(file, ...args) {
  if (process.argv[1] !== "current" && typeof file === "string" && file.endsWith("/client/client.js")) {
    if (process.argv[1] === "missing") throw Object.assign(new Error("missing fixture"), { code: "ENOENT" });
    return Buffer.from("stale fixture");
  }
  return read.call(this, file, ...args);
};
fs.writeFileSync = () => { throw new Error("check mode must not write"); };
process.argv.push("--check");
await import(process.argv[2]);
`;

for (const [fixture, expected] of [["current", 0], ["stale", 1], ["missing", 1]]) {
  test(`client bundle check: ${fixture}`, () => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", checkWithoutWriting, fixture, builder.href], {
      encoding: "utf8",
      timeout: 8000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr);
    if (expected) assert.match(result.stderr, /missing or stale; run npm run build:client/);
    else assert.match(result.stdout, /verified client\/client\.js/);
  });
}
