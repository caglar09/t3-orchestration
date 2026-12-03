import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { codexHomes, managedTomlBlock, withManagedHooks, withManagedToml } from "../setup.mjs";
import { parsePayloads } from "../t3-client.mjs";

test("config.toml gets one managed t3o block, idempotently, and loses it on uninstall", () => {
  const block = managedTomlBlock("/usr/bin/node", "/repo/codex/server.mjs");
  const original = 'model = "gpt"\n\n[mcp_servers.other]\ncommand = "x"\n';
  const once = withManagedToml(original, block);
  assert.equal(withManagedToml(once, block), once);
  assert.match(once, /\[mcp_servers\.t3o\]\ncommand = "\/usr\/bin\/node"\nargs = \["\/repo\/codex\/server\.mjs"\]/);
  assert.equal(withManagedToml(once, null), original);
  assert.throws(() => withManagedToml("[mcp_servers.t3o]\ncommand = \"y\"\n", block), /outside/);
});

test("hooks.json keeps the user's hooks and holds one copy of ours", () => {
  const user = { hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } };
  const once = withManagedHooks(user, true);
  assert.deepEqual(withManagedHooks(once, true), once);
  assert.equal(once.hooks.Stop.length, 2);
  assert.equal(once.hooks.Stop[1].hooks[0].tool, "turn_stop");
  assert.equal(once.hooks.Stop[1].hooks[0].input.turn_id, "${turn_id}");
  assert.equal(once.hooks.UserPromptSubmit[0].hooks[0].tool, "prompt_context");
  assert.deepEqual(withManagedHooks(once, false), user);
});

test("Codex homes come from T3's enabled Codex instances", async () => {
  const directory = await mkdtemp(join(tmpdir(), "t3o-"));
  const settingsPath = join(directory, "settings.json");
  await writeFile(settingsPath, JSON.stringify({ providerInstances: {
    codex: { driver: "codex", config: {} },
    work: { driver: "codex", config: { homePath: "/tmp/codex-work" } },
    off: { driver: "codex", enabled: false, config: { homePath: "/tmp/off" } },
  } }));
  const homes = await codexHomes({ settingsPath, environment: {} });
  assert.equal(homes.length, 2);
  assert.match(homes[0], /\/\.codex$/);
  assert.equal(homes[1], "/tmp/codex-work");
});

test("T3 replies are read from JSON and from event streams", () => {
  assert.deepEqual(parsePayloads("application/json", '{"id":1,"result":{}}'), [{ id: 1, result: {} }]);
  assert.deepEqual(parsePayloads("text/event-stream", 'event: message\ndata: {"id":2,"result":{"ok":true}}\n\n'), [{ id: 2, result: { ok: true } }]);
  assert.deepEqual(parsePayloads("application/json", ""), []);
});
