import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { memoryItem, withMemoryItem } from "./upgrade-reminders.mjs";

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
