import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { writeFile } from "node:fs/promises";

import { createPlugin, hashFromSession, threadHash } from "../plugin.mjs";
import { PLUGIN_PATH, loaderSource } from "../setup.mjs";

async function harness({ parentID, threadId = "worker-1", reminder = "[T3O_WORKER_V1] worker", permissions, threads = [] } = {}) {
  const home = await mkdtemp(join(tmpdir(), "t3o-opencode-"));
  await writeFile(join(home, "config.json"), JSON.stringify({ projects: [{ name: "demo", projectId: "project-1", coordinatorThreadId: "coord-1" }] }));
  const environment = { T3O_HOME: home, ...(threadId ? { T3CODE_THREAD_ID: threadId } : {}) };
  const contexts = [];
  const signals = [];
  const hooks = {};
  const plugin = createPlugin({
    environment,
    connect: async () => (work) => work(async (tool, args) => (tool === "t3_thread_list" ? { threads: threads.map((id) => ({ threadId: id })), nextCursor: null } : null)),
    context: async ({ environment: env }) => contexts.push(env.T3CODE_THREAD_ID) && (reminder ? { continue: true, hookSpecificOutput: { additionalContext: reminder } } : { continue: true }),
    signal: async (input) => signals.push(input.turnId),
  });
  const ctx = {
    app: { version: "2.4.5" },
    session: {
      get: async () => ({ id: "ses_1", parentID, permissions }),
      hook: async (name, callback) => { hooks[name] = callback; },
    },
    tool: {
      hook: async (name, callback) => { hooks[`tool.${name}`] = callback; },
    },
  };
  await plugin.setup(ctx);
  return { home, hooks, signals, contexts };
}

test("a root session gets the reminder and signals once per turn", async () => {
  const { hooks, signals } = await harness();
  await hooks.prompt({ sessionID: "ses_1", messageID: "msg_1" });
  const request = { sessionID: "ses_1", system: [], tools: { t3_thread_launch: {}, read: {} } };
  hooks.context(request);
  hooks.context(request);
  assert.deepEqual(request.system, [{ type: "text", text: "[T3O_WORKER_V1] worker" }]);

  await hooks["experimental.idle"]({ sessionID: "ses_1", background: [{ kind: "subagent", sessionID: "ses_1" }] });
  assert.deepEqual(signals, []);
  await hooks["experimental.idle"]({ sessionID: "ses_1", background: [] });
  assert.deepEqual(signals, ["ses_1:msg_1"]);
});

test("a coordinator session cannot wait for workers and sends no signal", async () => {
  const { hooks, signals } = await harness({ reminder: "[T3O_COORDINATOR_V1] coordinator" });
  await hooks.prompt({ sessionID: "ses_1", messageID: "msg_1" });
  await assert.rejects(() => hooks["tool.execute.before"]({ sessionID: "ses_1", tool: "t3-code-2e80b59182ef7021_t3_thread_wait" }), /does not wait/);
  await assert.doesNotReject(() => hooks["tool.execute.before"]({ sessionID: "ses_1", tool: "t3-code-2e80b59182ef7021_t3_thread_send" }));
  await hooks["experimental.idle"]({ sessionID: "ses_1", background: [] });
  assert.deepEqual(signals, []);
});

test("a worker may wait", async () => {
  const { hooks } = await harness();
  await hooks.prompt({ sessionID: "ses_1", messageID: "msg_1" });
  await assert.doesNotReject(() => hooks["tool.execute.before"]({ sessionID: "ses_1", tool: "x_t3_thread_wait" }));
});

test("a subagent session gets nothing", async () => {
  const { hooks, signals } = await harness({ parentID: "ses_0" });
  await hooks.prompt({ sessionID: "ses_1", messageID: "msg_1" });
  const request = { sessionID: "ses_1", system: [], tools: {} };
  hooks.context(request);
  await hooks["experimental.idle"]({ sessionID: "ses_1", background: [] });
  assert.deepEqual(request.system, []);
  assert.deepEqual(signals, []);
});

test("on T3's shared server, the thread is found by its MCP server hash", async () => {
  const permissions = [{ action: "*", resource: "*", effect: "ask" }, { action: `t3-code-${threadHash("worker-9")}_*`, resource: "*", effect: "allow" }];
  const { hooks, signals, contexts } = await harness({ threadId: "", permissions, threads: ["other", "worker-9"] });
  await hooks.prompt({ sessionID: "ses_1", messageID: "msg_1" });
  await hooks["experimental.idle"]({ sessionID: "ses_1", background: [] });
  assert.deepEqual(contexts, ["worker-9"]);
  assert.deepEqual(signals, ["ses_1:msg_1"]);
});

test("a session that is not a T3 thread gets nothing", async () => {
  const { hooks, signals } = await harness({ threadId: "", permissions: [] });
  await hooks.prompt({ sessionID: "ses_1", messageID: "msg_1" });
  await hooks["experimental.idle"]({ sessionID: "ses_1", background: [] });
  assert.deepEqual(signals, []);
});

test("a server named after the sanitized thread id matches too", async () => {
  const permissions = [{ action: "*", resource: "*", effect: "allow" }, { action: "t3-code-*", resource: "*", effect: "deny" }, { action: "t3-code-mcp_b5ffd58c-5ea9_*", resource: "*", effect: "allow" }];
  const { hooks, signals } = await harness({ threadId: "", permissions, threads: ["mcp:other", "mcp:b5ffd58c-5ea9"] });
  await hooks.prompt({ sessionID: "ses_1", messageID: "msg_1" });
  await hooks["experimental.idle"]({ sessionID: "ses_1", background: [] });
  assert.deepEqual(signals, ["ses_1:msg_1"]);
});

test("the server hash comes from an allow rule only", () => {
  const hash = threadHash("t");
  assert.equal(hashFromSession({ permissions: [{ action: `t3-code-${hash}_*`, effect: "deny" }] }), null);
  assert.equal(hashFromSession({ permissions: [{ action: `t3-code-${hash}_*`, effect: "allow" }] }), hash);
});

test("the log records the T3 tools the model sees", async () => {
  const { home, hooks } = await harness();
  hooks.context({ sessionID: "x", system: [], tools: { t3_thread_launch: {}, t3_thread_read: {}, bash: {} } });
  await new Promise((done) => setTimeout(done, 20));
  const log = await readFile(join(home, "opencode.log"), "utf8");
  assert.match(log, /loaded: opencode=2.4.5 mode=acp thread=worker-1/);
  assert.match(log, /T3 tools visible to the model: t3_thread_launch, t3_thread_read/);
});

test("the loader re-exports the plugin by file URL", () => {
  assert.match(loaderSource(), /^\/\/ Managed by t3-orchestration/);
  assert.ok(loaderSource().includes(`export { default } from "file://${PLUGIN_PATH}"`));
});
