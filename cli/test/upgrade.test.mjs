import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

import { fixture, ROOT, runBin } from "./helpers.mjs";

const setupScript = join(ROOT, "scripts", "fixtures", "upgrade-reminders-setup.mjs");

/** Two projects with old reminders, each linked to its own folder. */
async function twoProjects() {
  const f = await fixture();
  await promisify(execFile)(process.execPath, [setupScript, f.home]);
  const config = JSON.parse(await readFile(join(f.home, "config.json"), "utf8"));
  for (const project of config.projects) {
    project.repoPath = join(f.base, project.name);
    await mkdir(project.repoPath, { recursive: true });
  }
  await writeFile(join(f.home, "config.json"), JSON.stringify(config));
  const read = (name) => readFile(join(f.home, "projects", name, "coordinator.md"), "utf8");
  return { f, read, before: { alpha: await read("alpha"), beta: await read("beta") } };
}

test("inside a project only that project changes, without asking", async () => {
  const { f, read, before } = await twoProjects();
  const result = runBin(["upgrade"], { env: f.env, cwd: join(f.base, "alpha") });
  assert.equal(result.code, 0, result.stderr);
  assert.notEqual(await read("alpha"), before.alpha);
  assert.equal(await read("beta"), before.beta);
  assert.match(result.stdout, /alpha\/coordinator\.md \(Project memory:…\): item added/);
});

test("outside every project with no terminal and no --yes, nothing is written", async () => {
  const { f, read, before } = await twoProjects();
  const result = runBin(["upgrade"], { env: f.env, cwd: f.base });
  assert.equal(result.code, 2);
  assert.match(result.stdout, /alpha\/coordinator\.md \(Project memory:…\): item to add/);
  assert.match(result.stdout, /beta\/coordinator\.md \(A worker on a provider other than…\): item to add/);
  assert.match(result.stderr, /Apply to 2 projects\?.*--yes/);
  assert.equal(await read("alpha"), before.alpha);
  assert.equal(await read("beta"), before.beta);
});

test("outside every project with --yes, every project changes", async () => {
  const { f, read, before } = await twoProjects();
  const result = runBin(["upgrade", "--yes"], { env: f.env, cwd: f.base });
  assert.equal(result.code, 0, result.stderr);
  assert.notEqual(await read("alpha"), before.alpha);
  assert.notEqual(await read("beta"), before.beta);
});

test("--dry-run writes nothing anywhere", async () => {
  const { f, read, before } = await twoProjects();
  const result = runBin(["upgrade", "--all", "--dry-run"], { env: f.env, cwd: f.base });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /item to add/);
  assert.equal(await read("alpha"), before.alpha);
  assert.equal(await read("beta"), before.beta);
});

test("--json prints the changes without the new texts", async () => {
  const { f } = await twoProjects();
  const result = runBin(["upgrade", "--project", "beta", "--dry-run", "--json"], { env: f.env, cwd: f.base });
  const changes = JSON.parse(result.stdout);
  assert.ok(changes.length > 0);
  assert.ok(changes.every((change) => change.project === "beta" && !("next" in change)));
});

test("a missing repoPath is reported and the other projects still upgrade", async () => {
  const { f, read, before } = await twoProjects();
  await rm(join(f.base, "beta"), { recursive: true });
  const result = runBin(["upgrade", "--all", "--yes"], { env: f.env, cwd: f.base });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`beta: repoPath missing: ${join(f.base, "beta")}`));
  assert.notEqual(await read("alpha"), before.alpha);
});

test("nothing to change needs no confirmation", async () => {
  const { f } = await twoProjects();
  runBin(["upgrade", "--all", "--yes"], { env: f.env, cwd: f.base });
  const result = runBin(["upgrade"], { env: f.env, cwd: f.base });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Nothing to change\./);
});
