import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { promptContext, turnStop } from "../hooks.mjs";
import { handle } from "../server.mjs";

const coordinatorId = "coordinator-1";
const project = { name: "demo", projectId: "project-1", coordinatorThreadId: coordinatorId, memoryThreadId: "memory-1", excludedThreadIds: ["setup-1"] };

function page(threadId, { sender = coordinatorId, createdBy = "agent" } = {}) {
  return {
    thread: { threadId, title: "Fix billing", projectId: "project-1", createdBy, creationSource: "mcp", parentThreadId: null, archived: false },
    items: [{ position: 0, visibility: "local", sourceThreadId: threadId, type: "user_message", createdBy, creationSource: "mcp", senderThreadId: sender }],
  };
}

async function setup() {
  const home = await mkdtemp(join(tmpdir(), "t3o-codex-"));
  await mkdir(join(home, "projects", "demo"), { recursive: true });
  await writeFile(join(home, "config.json"), JSON.stringify({ version: 1, projects: [project] }));
  await writeFile(join(home, "projects", "demo", "coordinator.md"), "[T3O_COORDINATOR_V1] coordinator");
  await writeFile(join(home, "projects", "demo", "worker.md"), "[T3O_WORKER_V1] worker");
  return home;
}

function fakeT3(pages, { fail = false, refuseSend = false } = {}) {
  const calls = [];
  const connect = async () => async (work) => work(async (tool, args) => {
    calls.push({ tool, args });
    if (fail) throw new Error("refused");
    if (refuseSend && tool === "t3_thread_send") throw new Error("above this caller's limit");
    if (tool === "t3_thread_read") return pages[args.threadId] ?? { thread: { threadId: "other" } };
    return { delivery: "queued" };
  });
  return { calls, connect };
}

test("the coordinator and its workers get their reminder; other threads get nothing", async () => {
  const home = await setup();
  const t3 = fakeT3({
    [coordinatorId]: page(coordinatorId, { createdBy: "user", sender: null }),
    "worker-1": page("worker-1"),
    "manual-1": page("manual-1", { createdBy: "user", sender: null }),
    "setup-1": page("setup-1"),
  });
  const contextOf = async (threadId) =>
    (await promptContext({ environment: { T3O_HOME: home, T3CODE_THREAD_ID: threadId }, connect: t3.connect }))
      .hookSpecificOutput?.additionalContext;
  assert.match(await contextOf(coordinatorId), /T3O_COORDINATOR_V1/);
  assert.match(await contextOf("worker-1"), /T3O_WORKER_V1/);
  assert.equal(await contextOf("manual-1"), undefined);
  assert.equal(await contextOf("setup-1"), undefined);
  assert.equal(await contextOf(""), undefined);
});

test("a worker's Stop queues one signal to the coordinator; others send nothing", async () => {
  const home = await setup();
  const t3 = fakeT3({ "worker-1": page("worker-1"), [coordinatorId]: page(coordinatorId, { createdBy: "user", sender: null }) });
  const stop = (threadId) => turnStop({ environment: { T3O_HOME: home, T3CODE_THREAD_ID: threadId }, connect: t3.connect, turnId: "turn-9" });
  assert.deepEqual(await stop("worker-1"), { continue: true });
  assert.deepEqual(await stop(coordinatorId), { continue: true });
  const sends = t3.calls.filter((call) => call.tool === "t3_thread_send");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].args.threadId, coordinatorId);
  assert.equal(sends[0].args.mode, "queue");
  assert.equal(sends[0].args.clientRequestId, "t3o-signal:worker-1:turn-9");
  assert.match(sends[0].args.message, /\[T3O_SIGNAL_V1\]$/);
});

test("a send refused for the coordinator's mode falls back to the t3 CLI", async () => {
  const home = await setup();
  const t3 = fakeT3({ "worker-1": page("worker-1") }, { refuseSend: true });
  const fallbacks = [];
  const logs = [];
  await turnStop({
    environment: { T3O_HOME: home, T3CODE_THREAD_ID: "worker-1" },
    connect: t3.connect,
    sendFallback: async (threadId, message) => fallbacks.push({ threadId, message }),
    log: (line) => logs.push(line),
  });
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].threadId, coordinatorId);
  assert.match(fallbacks[0].message, /\[T3O_SIGNAL_V1\]$/);
  assert.match(logs[0], /using t3 thread send/);
});

test("an unreachable T3 or missing config fails open", async () => {
  const home = await setup();
  const t3 = fakeT3({}, { fail: true });
  const logs = [];
  assert.deepEqual(await promptContext({ environment: { T3O_HOME: home, T3CODE_THREAD_ID: "worker-1" }, connect: t3.connect }), { continue: true });
  assert.deepEqual(await turnStop({ environment: { T3O_HOME: home, T3CODE_THREAD_ID: "worker-1" }, connect: t3.connect, log: (line) => logs.push(line) }), { continue: true });
  assert.equal(logs.length, 1);
  const empty = await mkdtemp(join(tmpdir(), "t3o-empty-"));
  assert.deepEqual(await promptContext({ environment: { T3O_HOME: empty, T3CODE_THREAD_ID: "worker-1" }, connect: t3.connect }), { continue: true });
});

test("the MCP server answers hook calls with hook JSON and refuses the model", async () => {
  const home = await setup();
  const t3 = fakeT3({ "worker-1": page("worker-1") });
  const dependencies = { environment: { T3O_HOME: home, T3CODE_THREAD_ID: "worker-1" }, connect: t3.connect };
  const list = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ["prompt_context", "turn_stop"]);
  const hook = await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "prompt_context", arguments: {}, _meta: { threadId: "x" } } }, dependencies);
  assert.match(JSON.parse(hook.result.content[0].text).hookSpecificOutput.additionalContext, /T3O_WORKER_V1/);
  const model = await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "turn_stop", arguments: {}, _meta: { callId: "c1" } } }, dependencies);
  assert.equal(model.result.isError, true);
  assert.equal(t3.calls.filter((call) => call.tool === "t3_thread_send").length, 0);
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
});

test("promptContext appends the pending line for the coordinator and survives a corrupt queue", async () => {
  const home = await setup();
  const t3 = fakeT3({ [coordinatorId]: page(coordinatorId, { createdBy: "user", sender: null }), "worker-1": page("worker-1") });
  const queuePath = join(home, "projects", "demo", "rule-candidates.json");
  await writeFile(queuePath, JSON.stringify({ version: 1, candidates: [{ id: "c-1", status: "pending", askedAt: null }] }));
  const contextOf = async (threadId) =>
    (await promptContext({ environment: { T3O_HOME: home, T3CODE_THREAD_ID: threadId }, connect: t3.connect }))
      .hookSpecificOutput?.additionalContext;
  assert.match(await contextOf(coordinatorId), /^\[T3O_COORDINATOR_V1\] coordinator\n\n\[T3O_RULES_PENDING\] 1 rule or decision candidate wait/);
  assert.equal(await contextOf("worker-1"), "[T3O_WORKER_V1] worker");
  await writeFile(queuePath, "{not json");
  assert.equal(await contextOf(coordinatorId), "[T3O_COORDINATOR_V1] coordinator");
});
