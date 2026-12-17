import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { ROOT, fixture, runBin } from "./helpers.mjs";

const FAKE = join(ROOT, "cli", "test", "bin", "fake-python");

async function setup() {
  const repoA = await (async () => {
    const f = await fixture();
    return f;
  })();
  const a = join(repoA.base, "a");
  const lib = join(repoA.base, "lib-a");
  await mkdir(a);
  await mkdir(lib);
  const f = await fixture([
    { name: "a", projectId: "pa", libraryPath: lib, repoPath: a },
    { name: "b", projectId: "pb", libraryPath: null, repoPath: join(repoA.base, "b") },
  ]);
  await mkdir(join(repoA.base, "b"));
  return { ...f, a, b: join(repoA.base, "b"), lib, env: { ...f.env, T3O_PYTHON: FAKE } };
}

const argvOf = (stdout) => JSON.parse(stdout.trim().split("\n").pop());

test("memory runs memory.py with the project's library", async () => {
  const f = await setup();
  const result = runBin(["memory", "search", "foo"], { env: f.env, cwd: f.a });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(argvOf(result.stdout).argv, ["-I", join(ROOT, "scripts", "memory.py"), "--library", f.lib, "search", "foo"]);
});

test("memory on a project without a library refuses and does not run python", async () => {
  const f = await setup();
  const result = runBin(["memory", "status"], { env: f.env, cwd: f.b });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Project b has no memory library\./);
  assert.equal(result.stdout, "");
});

test("rules runs rules.py with --project, --project picks it from anywhere", async () => {
  const f = await setup();
  let result = runBin(["rules", "pending"], { env: f.env, cwd: f.a });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(argvOf(result.stdout).argv, ["-I", join(ROOT, "scripts", "rules.py"), "--project", "a", "pending"]);
  result = runBin(["rules", "--project", "b", "status"], { env: f.env, cwd: f.base });
  assert.deepEqual(argvOf(result.stdout).argv.slice(-3), ["--project", "b", "status"]);
});

test("rules outside every project is a usage error", async () => {
  const f = await setup();
  const result = runBin(["rules", "pending"], { env: f.env, cwd: f.base });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /Not inside a registered project/);
});

test("the child's exit code and stdin pass through", async () => {
  const f = await setup();
  const result = runBin(["memory", "add"], { env: { ...f.env, FAKE_EXIT: "3" }, cwd: f.a, input: '{"x":1}' });
  assert.equal(result.code, 3);
  assert.equal(argvOf(result.stdout).stdin, '{"x":1}');
});

test("accounts and probe run their scripts with the remaining arguments", async () => {
  const f = await setup();
  const { run } = await import("../commands/passthrough.mjs");
  const calls = [];
  const context = { pluginRoot: ROOT, cwd: f.base, env: f.env, interactive: async (...args) => (calls.push(args), 0), err() {} };
  assert.equal(await run("accounts", ["codex"], {}, context), 0);
  assert.equal(await run("probe", ["antigravity", "status"], {}, context), 0);
  assert.deepEqual(calls[0].slice(0, 2), [process.execPath, [join(ROOT, "scripts", "accounts.mjs"), "codex"]]);
  assert.deepEqual(calls[1].slice(0, 2), [process.execPath, [join(ROOT, "scripts", "antigravity-probe.mjs"), "status"]]);
  await assert.rejects(run("probe", ["other"], {}, context), /probe antigravity/);
});
