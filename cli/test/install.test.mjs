import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { withPluginDir } from "../claude-settings.mjs";
import { main } from "../main.mjs";
import { ROOT, fixture, io } from "./helpers.mjs";

const SETTINGS = {
  providerInstances: {
    claude_main: { driver: "claudeAgent", config: { launchArgs: ["--verbose"] } },
    claude_work: { driver: "claudeAgent", config: { launchArgs: "--model opus" } },
    claude_off: { driver: "claudeAgent", enabled: false, config: { launchArgs: [] } },
    codex_main: { driver: "codex", config: {} },
  },
};

test("withPluginDir adds to each enabled Claude instance, keeps both forms, is idempotent and reversible", () => {
  const { settings, changed } = withPluginDir(SETTINGS, "/p root", true);
  assert.deepEqual(changed, ["claude_main", "claude_work"]);
  assert.deepEqual(settings.providerInstances.claude_main.config.launchArgs, ["--verbose", "--plugin-dir", "/p root"]);
  assert.equal(settings.providerInstances.claude_work.config.launchArgs, '--model opus --plugin-dir "/p root"');
  assert.deepEqual(settings.providerInstances.claude_off.config.launchArgs, []);
  assert.deepEqual(settings.providerInstances.codex_main, SETTINGS.providerInstances.codex_main);
  assert.deepEqual(withPluginDir(settings, "/p root", true).changed, []);
  const removed = withPluginDir(settings, "/p root", false);
  assert.deepEqual(removed.settings.providerInstances.claude_main.config.launchArgs, ["--verbose"]);
  assert.equal(removed.settings.providerInstances.claude_work.config.launchArgs, "--model opus");
});

async function setup(projects = []) {
  const f = await fixture(projects);
  const path = join(f.t3Home, "userdata", "settings.json");
  await writeFile(path, JSON.stringify(SETTINGS));
  const calls = [];
  const interactive = async (command, args) => (calls.push([command, ...args]), 0);
  return { ...f, path, calls, interactive };
}

test("install claude asks, then writes the backup and the new settings", async () => {
  const f = await setup();
  let streams = io({ env: f.env, cwd: f.base, tty: true, answers: "n\n" });
  assert.equal(await main(["install", "claude"], { ...streams, interactive: f.interactive }), 0);
  assert.match(streams.stdout.text, /claude_main, claude_work\? \[y\/N\]/);
  assert.deepEqual(JSON.parse(await readFile(f.path, "utf8")), SETTINGS);

  streams = io({ env: f.env, cwd: f.base, tty: true, answers: "y\n" });
  assert.equal(await main(["install", "claude"], { ...streams, interactive: f.interactive }), 0);
  const written = JSON.parse(await readFile(f.path, "utf8"));
  assert.deepEqual(written.providerInstances.claude_main.config.launchArgs, ["--verbose", "--plugin-dir", ROOT]);
  assert.deepEqual(JSON.parse(await readFile(`${f.path}.t3o-backup`, "utf8")), SETTINGS);
  assert.match(streams.stdout.text, /Restart T3 Code/);
});

test("uninstall claude refuses while projects use the plugin", async () => {
  const f = await setup([{ name: "a" }, { name: "b" }]);
  const streams = io({ env: f.env, cwd: f.base });
  assert.equal(await main(["uninstall", "claude", "--yes"], { ...streams, interactive: f.interactive }), 1);
  assert.match(streams.stderr.text, /Projects still use the plugin: a, b/);
});

test("install with no argument installs the providers T3 has; codex runs its own setup", async () => {
  const f = await setup();
  const streams = io({ env: f.env, cwd: f.base });
  assert.equal(await main(["install", "--yes"], { ...streams, interactive: f.interactive }), 0);
  assert.deepEqual(f.calls, [[process.execPath, join(ROOT, "codex", "setup.mjs"), "install"]]);
  assert.match(streams.stdout.text, /Claude: added to claude_main, claude_work/);
});
