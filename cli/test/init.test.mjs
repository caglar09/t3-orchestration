import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { exec } from "../context.mjs";
import { main } from "../main.mjs";
import { renderReminders } from "../templates.mjs";
import { ROOT, fixture, io } from "./helpers.mjs";

test("renderReminders fills every placeholder and drops the items without a library or repo", async () => {
  const files = await renderReminders({ pluginRoot: ROOT, projectName: "demo", coordinatorThreadId: "t1", libraryPath: null, repoPath: null, rules: ["Use pnpm", "- Reply in Turkish"] });
  for (const text of Object.values(files)) assert.doesNotMatch(text, /\{\{/);
  assert.match(files["coordinator.md"], /\[T3O_COORDINATOR_V1\]/);
  assert.match(files["coordinator.md"], /Project rules:\n- Use pnpm\n- Reply in Turkish\n$/);
  assert.doesNotMatch(files["coordinator.md"], /- Project memory:/);
  assert.doesNotMatch(files["coordinator.md"], /- Project rules and decisions:/);
  const full = await renderReminders({ pluginRoot: ROOT, projectName: "demo", coordinatorThreadId: "t1", libraryPath: "/lib", repoPath: "/repo", rules: [] });
  assert.match(full["coordinator.md"], /- Project memory: before briefing a topic, read `\/lib\/MEMORY.md`/);
  assert.match(full["coordinator.md"], /rules.py" --project demo propose/);
  assert.match(full["worker.md"], /Project rules:\n- \(none\)\n$/);
});

const SETTINGS = { providerInstances: { claude_main: { driver: "claudeAgent", config: {} }, codex_main: { driver: "codex", config: {} } } };

async function setup({ projects = [], launch } = {}) {
  const f = await fixture(projects);
  const folder = join(f.base, "Demo App");
  await mkdir(folder);
  await exec("git", ["init", "-q", folder]);
  await writeFile(join(f.t3Home, "userdata", "settings.json"), JSON.stringify(SETTINGS));
  const calls = [];
  const t3 = async (work) =>
    work(async (tool, input) => {
      calls.push([tool, input]);
      if (tool === "t3_project_list") return { projects: [{ id: "p-other", title: "Other", workspaceRoot: f.base + "/x" }, { id: "p-demo", title: "Demo", workspaceRoot: folder }] };
      if (launch) return launch(input);
      return { threadId: `thread-${input.title}`, link: `t3://thread/${input.title}` };
    });
  return { ...f, folder, calls, t3 };
}

test("init with flags creates the coordinator, writes the reminders, then config.json", async () => {
  const f = await setup();
  const rulesFile = join(f.base, "rules.txt");
  await writeFile(rulesFile, "Use pnpm\n- Never touch production\n");
  const streams = io({ env: f.env, cwd: f.folder });
  const code = await main(["init", "--name", "demo", "--rules-file", rulesFile, "--no-memory", "--coordinator", "codex_main", "--yes"], { ...streams, t3: f.t3 });
  assert.equal(code, 0, streams.stderr.text);
  const launches = f.calls.filter(([tool]) => tool === "t3_thread_launch");
  assert.deepEqual(launches, [["t3_thread_launch", { projectId: "p-demo", title: "Orchestration", modelSelection: { instanceId: "codex_main" } }]]);
  const dir = join(f.home, "projects", "demo");
  assert.deepEqual((await readdir(dir)).sort(), ["coordinator.md", "worker-manual.md", "worker.md"]);
  const coordinator = await readFile(join(dir, "coordinator.md"), "utf8");
  assert.match(coordinator, /\(thread thread-Orchestration\)/);
  assert.match(coordinator, /- Never touch production/);
  assert.match(coordinator, /- Project rules and decisions:/);
  const config = JSON.parse(await readFile(join(f.home, "config.json"), "utf8"));
  assert.deepEqual(config.projects, [
    { name: "demo", projectId: "p-demo", coordinatorThreadId: "thread-Orchestration", memoryThreadId: null, excludedThreadIds: [], libraryPath: null, repoPath: f.folder },
  ]);
  assert.match(streams.stdout.text, /Coordinator: t3:\/\/thread\/Orchestration\n$/);
});

test("--memory copies the library and launches the memory thread with its schedule", async () => {
  const f = await setup();
  const streams = io({ env: f.env, cwd: f.folder });
  const code = await main(["init", "--name", "demo", "--memory", "--memory-every", "10", "--yes"], { ...streams, t3: f.t3 });
  assert.equal(code, 0, streams.stderr.text);
  const library = join(f.home, "projects", "demo", "library");
  assert.match(await readFile(join(library, "MEMORY.md"), "utf8"), /^# demo memory/);
  const memory = f.calls.find(([tool, input]) => tool === "t3_thread_launch" && input.title === "Memory")[1];
  assert.equal(memory.modelSelection.instanceId, "claude_main");
  assert.match(memory.message, /everyMs: 600000/);
  assert.match(memory.message, /skills\/memory\/SKILL\.md/);
  const project = JSON.parse(await readFile(join(f.home, "config.json"), "utf8")).projects[0];
  assert.equal(project.memoryThreadId, "thread-Memory");
  assert.equal(project.libraryPath, library);
});

test("a folder that is already a project is refused without calling T3", async () => {
  const f = await setup();
  await writeFile(join(f.home, "config.json"), JSON.stringify({ version: 1, projects: [{ name: "old", repoPath: f.folder }] }));
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(["init", "--yes"], { ...streams, t3: f.t3 }), 1);
  assert.match(streams.stderr.text, /This folder is project old\. Use t3o upgrade\./);
  assert.deepEqual(f.calls, []);
});

test("a T3 project registered under another folder is refused, nothing written", async () => {
  const f = await setup();
  const before = JSON.stringify({ version: 1, projects: [{ name: "old", projectId: "p-demo", repoPath: join(f.base, "elsewhere") }] });
  await writeFile(join(f.home, "config.json"), before);
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(["init", "--name", "demo", "--yes"], { ...streams, t3: f.t3 }), 1);
  assert.match(streams.stderr.text, /already registered as old/);
  assert.equal(await readFile(join(f.home, "config.json"), "utf8"), before);
});

test("T3 refusing the coordinator leaves nothing behind and prints the setup prompt", async () => {
  const f = await setup({ launch: () => { throw new Error("forbidden"); } });
  const before = await readFile(join(f.home, "config.json"), "utf8");
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--yes"], { ...streams, t3: f.t3 }), 1);
  assert.match(streams.stderr.text, new RegExp(`Read ${ROOT}/skills/setup/SKILL.md and follow it`));
  assert.equal(await readFile(join(f.home, "config.json"), "utf8"), before);
  await assert.rejects(readdir(join(f.home, "projects", "demo")));
});

test("T3 not running prints the setup prompt", async () => {
  const f = await setup();
  const streams = io({ env: f.env, cwd: f.folder });
  const down = async () => { throw new Error("T3 Code is not running."); };
  assert.equal(await main(["init", "--yes"], { ...streams, t3: down }), 1);
  assert.match(streams.stderr.text, /T3 not reachable: T3 Code is not running\./);
  assert.match(streams.stderr.text, /SKILL\.md and follow it/);
});

test("interactive init asks name, rules, memory, interval, coordinator and memory instance in order", async () => {
  const f = await setup();
  const streams = io({ env: f.env, cwd: f.folder, tty: true, answers: "\nUse pnpm; Reply in Turkish\ny\n15\ncodex_main\n\ny\n" });
  const code = await main(["init"], { ...streams, t3: f.t3 });
  assert.equal(code, 0, streams.stdout.text + streams.stderr.text);
  const prompts = [...streams.stdout.text.matchAll(/(Project name|Project rules|Enable long-term memory|Memory pass every|Coordinator instance|Memory thread instance)/g)].map((m) => m[1]);
  assert.deepEqual(prompts, ["Project name", "Project rules", "Enable long-term memory", "Memory pass every", "Coordinator instance", "Memory thread instance"]);
  assert.match(streams.stdout.text, /Project name \[demo-app\]/);
  const project = JSON.parse(await readFile(join(f.home, "config.json"), "utf8")).projects[0];
  assert.equal(project.name, "demo-app");
  const memory = f.calls.find(([tool, input]) => tool === "t3_thread_launch" && input.title === "Memory")[1];
  assert.equal(memory.modelSelection.instanceId, "codex_main");
  assert.match(memory.message, /everyMs: 900000/);
  assert.match(await readFile(join(f.home, "projects", "demo-app", "worker.md"), "utf8"), /- Use pnpm\n- Reply in Turkish\n$/);
});
