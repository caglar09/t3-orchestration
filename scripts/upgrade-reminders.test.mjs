import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";

import { memoryItem, projectRules, templateItem, withItem, withMemoryItem, workerManual } from "./upgrade-reminders.mjs";

const values = { libraryPath: "/lib", pluginRoot: "/plugin" };

test("only the coordinator template has the memory item", async () => {
  const worker = await readFile(new URL("../templates/worker.md", import.meta.url), "utf8");
  assert.throws(() => memoryItem(worker, values), /no Project memory item/);
});

test("the memory item is taken from the coordinator template and filled in", async () => {
  for (const file of ["coordinator.md"]) {
    const item = memoryItem(await readFile(new URL(`../templates/${file}`, import.meta.url), "utf8"), values);
    assert.match(item, /^- Project memory:/);
    assert.match(item, /\/lib\/MEMORY\.md/);
    assert.match(item, /python3 "\/plugin\/scripts\/memory\.py" --library "\/lib" search/);
    assert.doesNotMatch(item, /\{\{/);
  }
});

test("an old reminder gets the item once, before its anchor", () => {
  const old = "[T3O_WORKER_V1] header\n\n- Do only your brief.\n- The plugin notifies the coordinator.\n\nProject rules:\n- x\n";
  const item = "- Project memory: read it.\n  second line";
  const next = withMemoryItem(old, item, "- The plugin notifies");
  assert.match(next, /- Do only your brief\.\n- Project memory: read it\.\n  second line\n- The plugin notifies/);
  assert.equal(withMemoryItem(next, item, "- The plugin notifies"), null);
});

test("a reminder without the anchor gets the item before its rules", () => {
  const next = withMemoryItem("header\n- a\n\nProject rules:\n- x\n", "- Project memory: y", "- missing");
  assert.equal(next, "header\n- a\n- Project memory: y\n\nProject rules:\n- x\n");
});

const fullValues = { ...values, projectName: "my-app", coordinatorThreadId: "coord-1" };

test("the other-provider item is taken from the coordinator template and filled in", async () => {
  const template = await readFile(new URL("../templates/coordinator.md", import.meta.url), "utf8");
  const item = templateItem(template, "- A worker on a provider other than", fullValues);
  assert.match(item, /projects\/my-app\/worker-manual\.md/);
  assert.match(item, /never `worker\.md`/);
  assert.doesNotMatch(item, /\{\{/);
});

test("an old coordinator gets the other-provider item once, before the signal rule", () => {
  const old = "header\n- A message ending with [T3O_SIGNAL_V1] means x.\n\nProject rules:\n- x\n";
  const item = "- A worker on a provider other than Claude: paste it.";
  const next = withItem(old, item, "- A message ending with [T3O_SIGNAL_V1]", "- A worker on a provider other than");
  assert.match(next, /paste it\.\n- A message ending/);
  assert.equal(withItem(next, item, "- A message ending", "- A worker on a provider other than"), null);
});

test("the project rules are read from the end of a reminder", () => {
  assert.equal(projectRules("head\n\nProject rules:\n- one\n- two\n"), "- one\n- two");
  assert.equal(projectRules("no rules here"), null);
});

test("worker-manual is filled from the template and the worker rules", async () => {
  const template = await readFile(new URL("../templates/worker-manual.md", import.meta.url), "utf8");
  const manual = workerManual(template, fullValues, "[T3O_WORKER_V1] x\n\nProject rules:\n- Reply in Turkish.\n");
  assert.match(manual, /^\[T3O_WORKER_V1\]/);
  assert.match(manual, /threadId: "coord-1"/);
  assert.match(manual, /\[T3O_SIGNAL_V1\]/);
  assert.match(manual, /Project rules:\n- Reply in Turkish\.\n$/);
  assert.doesNotMatch(manual, /\{\{/);
  assert.doesNotMatch(manual, /plugin notifies the coordinator automatically/);
});

test("the rules item is taken from the coordinator template and filled in", async () => {
  const template = await readFile(new URL("../templates/coordinator.md", import.meta.url), "utf8");
  const item = templateItem(template, "- Project rules and decisions:", fullValues);
  assert.match(item, /python3 "\/plugin\/scripts\/rules\.py" --project my-app propose/);
  assert.match(item, /match --paths/);
  assert.doesNotMatch(item, /\{\{/);
  const lines = template.split("\n");
  const start = lines.findIndex((line) => line.startsWith("- Project rules and decisions:"));
  assert.equal(lines.findIndex((line) => line.startsWith("- An ended turn")), start + item.split("\n").length);
});

test("the rules item is added only to projects with a repoPath", async () => {
  const home = await mkdtemp(join(tmpdir(), "t3o-upgrade-"));
  // Has every other coordinator item already, so the rules item is the only change.
  const old = "[T3O_COORDINATOR_V1] header\n\n- A worker on a provider other than Claude: x.\n" +
    "- After launching or messaging a worker, end your turn.\n- A message ending with [T3O_SIGNAL_V1] means x.\n" +
    "- First item.\n- An ended turn is not finished work.\n\nProject rules:\n- x\n";
  const projects = [
    { name: "with-repo", projectId: "p1", coordinatorThreadId: "c1", repoPath: "/work/app" },
    { name: "without-repo", projectId: "p2", coordinatorThreadId: "c2" },
  ];
  for (const project of projects) {
    await mkdir(join(home, "projects", project.name), { recursive: true });
    await writeFile(join(home, "projects", project.name, "coordinator.md"), old);
  }
  await writeFile(join(home, "config.json"), JSON.stringify({ version: 1, projects }));
  const script = new URL("./upgrade-reminders.mjs", import.meta.url).pathname;
  const { stdout } = await promisify(execFile)(process.execPath, [script], { env: { ...process.env, T3O_HOME: home } });

  const upgraded = await readFile(join(home, "projects", "with-repo", "coordinator.md"), "utf8");
  assert.match(upgraded, /- First item\.\n- Project rules and decisions: [^]*--project with-repo propose[^]*\n- An ended turn/);
  assert.equal(await readFile(join(home, "projects", "with-repo", "coordinator.md.bak"), "utf8"), old);
  assert.doesNotMatch(await readFile(join(home, "projects", "without-repo", "coordinator.md"), "utf8"), /Project rules and decisions/);
  assert.match(stdout, /without-repo\/coordinator\.md \(Project rules and decisions:…\): no repoPath, skipped/);
});

// planUpgrade / applyUpgrade: the same changes as the script, computed before anything is written.
import { applyUpgrade, formatChange, planUpgrade } from "./upgrade-reminders.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const setupScript = fileURLToPath(new URL("./fixtures/upgrade-reminders-setup.mjs", import.meta.url));
const expected = JSON.parse(await readFile(new URL("./fixtures/upgrade-reminders-output.json", import.meta.url), "utf8"));

async function oldProjects() {
  const home = await mkdtemp(join(tmpdir(), "t3o-plan-"));
  await promisify(execFile)(process.execPath, [setupScript, home]);
  const config = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
  return { home, projects: config.projects };
}

test("planUpgrade computes the changes and writes nothing", async () => {
  const { home, projects } = await oldProjects();
  const before = await readFile(join(home, "projects", "alpha", "coordinator.md"), "utf8");
  const changes = await planUpgrade(projects[0], { home, pluginRoot: PLUGIN_ROOT });
  assert.deepEqual(changes.map((change) => change.kind), ["item-added", "item-added", "item-added", "item-added", "file-written"]);
  assert.equal(await readFile(join(home, "projects", "alpha", "coordinator.md"), "utf8"), before);
  await assert.rejects(readFile(join(home, "projects", "alpha", "worker-manual.md")));
});

test("applyUpgrade writes the final text once, with the original in .bak", async () => {
  const { home, projects } = await oldProjects();
  const path = join(home, "projects", "alpha", "coordinator.md");
  const before = await readFile(path, "utf8");
  await applyUpgrade(await planUpgrade(projects[0], { home, pluginRoot: PLUGIN_ROOT }));
  assert.equal((await readFile(path, "utf8")).replaceAll(PLUGIN_ROOT, "<PLUGIN_ROOT>"), expected.files["alpha/coordinator.md"]);
  assert.equal(await readFile(`${path}.bak`, "utf8"), before);
  const again = await planUpgrade(projects[0], { home, pluginRoot: PLUGIN_ROOT });
  assert.ok(again.every((change) => change.kind === "skipped"));
  assert.equal(again[0].reason, "already has it");
});

test("the script prints the same lines and writes the same files as before the split", async () => {
  const { home } = await oldProjects();
  const script = fileURLToPath(new URL("./upgrade-reminders.mjs", import.meta.url));
  const env = { ...process.env, T3O_HOME: home };
  const first = await promisify(execFile)(process.execPath, [script], { env });
  assert.deepEqual(first.stdout.split("\n"), [...expected.firstRun, ""]);
  const second = await promisify(execFile)(process.execPath, [script], { env });
  assert.deepEqual(second.stdout.trimEnd().split("\n"), expected.secondRun);
  for (const [file, text] of Object.entries(expected.files)) {
    assert.equal((await readFile(join(home, "projects", file), "utf8")).replaceAll(PLUGIN_ROOT, "<PLUGIN_ROOT>"), text, file);
  }
});

test("formatChange words a dry run as what would happen", () => {
  const change = { kind: "item-added", label: "a/coordinator.md (X…)", file: "coordinator.md" };
  assert.equal(formatChange(change), "a/coordinator.md (X…): item added (backup: coordinator.md.bak)");
  assert.equal(formatChange(change, { dryRun: true }), "a/coordinator.md (X…): item to add");
  assert.equal(formatChange({ kind: "file-written", label: "a/worker-manual.md" }, { dryRun: true }), "a/worker-manual.md: to write");
  assert.equal(formatChange({ kind: "skipped", label: "a/x", reason: "no memory, skipped" }), "a/x: no memory, skipped");
});
