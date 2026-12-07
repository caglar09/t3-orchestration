import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createPlugin } from "../plugin.mjs";
import { PLUGIN_PATH, withPlugin } from "../setup.mjs";

async function harness({ parentID, threadId = "worker-1", reminder = "[T3O_WORKER_V1] worker" } = {}) {
  const home = await mkdtemp(join(tmpdir(), "t3o-opencode-"));
  const environment = { T3O_HOME: home, T3CODE_THREAD_ID: threadId };
  const signals = [];
  const hooks = {};
  const plugin = createPlugin({
    environment,
    connect: async () => (work) => work(),
    context: async () => (reminder ? { continue: true, hookSpecificOutput: { additionalContext: reminder } } : { continue: true }),
    signal: async (input) => signals.push(input.turnId),
  });
  const ctx = {
    app: { version: "2.4.5" },
    session: {
      get: async () => ({ id: "ses_1", parentID }),
      hook: async (name, callback) => { hooks[name] = callback; },
    },
  };
  await plugin.setup(ctx);
  return { home, hooks, signals };
}

test("a root session gets the reminder and signals once per turn", async () => {
  const { hooks, signals } = await harness();
  await hooks.prompt({ sessionID: "ses_1" });
  const request = { sessionID: "ses_1", system: [], tools: { t3_thread_launch: {}, read: {} } };
  hooks.context(request);
  hooks.context(request);
  assert.deepEqual(request.system, [{ type: "text", text: "[T3O_WORKER_V1] worker" }]);

  await hooks["experimental.idle"]({ sessionID: "ses_1", background: [{ kind: "subagent", sessionID: "ses_1" }] });
  assert.deepEqual(signals, []);
  await hooks["experimental.idle"]({ sessionID: "ses_1", background: [] });
  assert.deepEqual(signals, ["ses_1:1"]);
});

test("a subagent session gets nothing", async () => {
  const { hooks, signals } = await harness({ parentID: "ses_0" });
  await hooks.prompt({ sessionID: "ses_1" });
  const request = { sessionID: "ses_1", system: [], tools: {} };
  hooks.context(request);
  await hooks["experimental.idle"]({ sessionID: "ses_1", background: [] });
  assert.deepEqual(request.system, []);
  assert.deepEqual(signals, []);
});

test("outside T3 nothing is registered", async () => {
  const { hooks } = await harness({ threadId: "" });
  assert.deepEqual(Object.keys(hooks), []);
});

test("the log records the T3 tools the model sees", async () => {
  const { home, hooks } = await harness();
  hooks.context({ sessionID: "x", system: [], tools: { t3_thread_launch: {}, t3_thread_read: {}, bash: {} } });
  await new Promise((done) => setTimeout(done, 20));
  const log = await readFile(join(home, "opencode.log"), "utf8");
  assert.match(log, /loaded: thread=worker-1/);
  assert.match(log, /T3 tools visible to the model: t3_thread_launch, t3_thread_read/);
});

test("setup adds and removes only its own plugin entry", () => {
  const config = { $schema: "x", plugins: ["other"] };
  const installed = withPlugin(config, true);
  assert.deepEqual(installed.plugins, ["other", PLUGIN_PATH]);
  assert.deepEqual(withPlugin(installed, true).plugins, ["other", PLUGIN_PATH]);
  assert.deepEqual(withPlugin(installed, false), config);
  assert.equal("plugins" in withPlugin({ plugins: [PLUGIN_PATH] }, false), false);
});
