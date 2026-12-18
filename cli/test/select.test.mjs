import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { modelEntry, modelsFromCapabilities, modelsFromManifest } from "../catalog.mjs";
import { menuKey, menuLines, select } from "../select.mjs";

test("menuKey moves with arrows, wraps, jumps on digits, ends on Enter and cancels on Ctrl-C", () => {
  const start = { index: 0, done: false, cancelled: false };
  assert.equal(menuKey(start, { name: "up" }, 3).index, 2);
  assert.equal(menuKey(start, { name: "down" }, 3).index, 1);
  assert.equal(menuKey({ ...start, index: 2 }, { name: "down" }, 3).index, 0);
  assert.equal(menuKey(start, { name: "j" }, 3).index, 1);
  assert.equal(menuKey(start, { sequence: "3" }, 3).index, 2);
  assert.equal(menuKey(start, { sequence: "7" }, 3).index, 0);
  assert.equal(menuKey(start, { name: "return" }, 3).done, true);
  assert.equal(menuKey(start, { name: "c", ctrl: true }, 3).cancelled, true);
  assert.equal(menuKey(start, { name: "escape" }, 3).cancelled, true);
});

test("menuLines marks the current item", () => {
  const lines = menuLines("Pick", [{ label: "a" }, { label: "b", hint: "B" }], 1);
  assert.equal(lines.length, 3);
  assert.match(lines[2], /❯ b/);
  assert.doesNotMatch(lines[1], /❯/);
});

function rawContext(keys) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const modes = [];
  stdin.setRawMode = (on) => modes.push(on);
  const stdout = { text: "", write(chunk) { this.text += chunk; return true; } };
  setImmediate(() => stdin.write(keys));
  return { context: { isTTY: true, stdin, stdout, out: (line) => stdout.write(`${line}\n`) }, stdout, modes };
}

test("in a raw terminal the arrow keys pick and raw mode is switched off again", async () => {
  const { context, stdout, modes } = rawContext("\x1b[B\x1b[B\r");
  const at = await select(context, "Model", [{ label: "a" }, { label: "b" }, { label: "c" }], 0);
  assert.equal(at, 2);
  assert.deepEqual(modes, [true, false]);
  assert.match(stdout.text, /✔.*Model.*c/);
  assert.match(stdout.text, /\x1b\[\?25h/);
});

test("Ctrl-C in the menu cancels with exit 130", async () => {
  const { context, modes } = rawContext("\x03");
  await assert.rejects(select(context, "Model", [{ label: "a" }], 0), (error) => error.exitCode === 130);
  assert.deepEqual(modes, [true, false]);
});

test("modelsFromCapabilities reads instances with model lists in several shapes", () => {
  const listed = modelsFromCapabilities({ providers: [{ instanceId: "c1", driver: "claudeAgent", models: [{ slug: "m1", name: "M1" }, "m2"] }] });
  assert.deepEqual(listed.get("c1"), [{ slug: "m1", name: "M1" }, { slug: "m2", name: "m2" }]);
  const keyed = modelsFromCapabilities({ instances: { x1: { driver: "codex", availableModels: [{ id: "g1", displayName: "G1" }] } } });
  assert.deepEqual(keyed.get("x1"), [{ slug: "g1", name: "G1" }]);
  const nested = modelsFromCapabilities({ data: { providers: [{ id: "c2", driver: "claudeAgent", models: [{ model: "m3", available: false }, { value: "m4", label: "M4" }] }] } });
  assert.deepEqual(nested.get("c2"), [{ slug: "m4", name: "M4" }]);
  assert.equal(modelsFromCapabilities({ providers: [{ instanceId: "off", enabled: false, models: ["m"] }] }).size, 0);
  assert.equal(modelsFromCapabilities(null).size, 0);
});

test("modelsFromManifest puts current models first and drops switched-off ones", () => {
  const manifest = { manifest: { providers: { codex: { models: [{ slug: "a", status: "disabled" }, { slug: "b", name: "B" }, { slug: "c" }] } }, currentModels: { codex: ["c"] } } };
  assert.deepEqual(modelsFromManifest(manifest, "codex"), [{ slug: "c", name: "c" }, { slug: "b", name: "B" }]);
  assert.deepEqual(modelsFromManifest(manifest, "claudeAgent"), []);
  assert.deepEqual(modelsFromManifest(null, "codex"), []);
  assert.equal(modelEntry({ name: "no slug" }), null);
});
