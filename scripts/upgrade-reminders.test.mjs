import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
