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

// T3 keeps a modelSelection on each thread; init takes its default model from there.
const THREADS = [
  { threadId: "old-1", modelSelection: { instanceId: "codex_main", model: "gpt-codex-test" } },
  { threadId: "old-2", modelSelection: { instanceId: "claude_main", model: "claude-test" } },
];

const HELP = "USAGE: t3 thread start <project> <message|->\n  --provider <id>\n  --model <slug>\n  --title <text>\n  --json\n";
const HELP_WITH_MODE = `${HELP}  --runtime-mode <mode>\n`;
const FAKE_T3 = "/fake/bin/t3";

/** The value after `name` in an argument list, or undefined. */
const after = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

async function setup({ projects = [], launch, threads = THREADS, t3Projects, capabilities, settings = SETTINGS, help = HELP, start, projectMode = "full-access" } = {}) {
  const f = await fixture(projects);
  const folder = join(f.base, "Demo App");
  await mkdir(folder);
  await exec("git", ["init", "-q", folder]);
  await writeFile(join(f.t3Home, "userdata", "settings.json"), JSON.stringify(settings));
  const calls = [];
  const started = [];
  const cliCalls = [];
  f.env.T3O_T3_BIN = FAKE_T3;
  // git runs for real; `t3` is faked: the thread gets --runtime-mode, else the project's default.
  const run = async (command, args, options) => {
    if (command !== FAKE_T3) return exec(command, args, options);
    cliCalls.push({ args, cwd: options?.cwd });
    if (args.includes("--help")) return help ? { code: 0, stdout: help, stderr: "" } : { code: 1, stdout: "", stderr: "unknown command: thread" };
    const thread = { threadId: `thread-${after(args, "--title")}`, title: after(args, "--title"), runtimeMode: after(args, "--runtime-mode") ?? projectMode };
    if (start) return start({ args, thread, started });
    started.push(thread);
    return { code: 0, stdout: `${JSON.stringify({ threadId: thread.threadId })}\n`, stderr: "" };
  };
  const t3 = async (work) =>
    work(async (tool, input) => {
      calls.push([tool, input]);
      if (tool === "t3_project_list") return { projects: t3Projects ?? [{ id: "p-other", title: "Other", workspaceRoot: f.base + "/x" }, { id: "p-demo", title: "Demo", workspaceRoot: folder }] };
      if (tool === "t3_thread_list") return { threads: input.projectId === "p-demo" ? [...started, ...threads] : [] };
      if (tool === "t3_thread_read") return { thread: started.find((thread) => thread.threadId === input.threadId) ?? {} };
      if (tool === "orchestrator_capabilities") {
        if (!capabilities) throw new Error("unknown tool");
        return capabilities;
      }
      if (launch) return launch(input);
      return { threadId: `thread-${input.title}`, link: `t3://thread/${input.title}` };
    });
  return { ...f, folder, calls, t3, run, cliCalls };
}

/** What the memory thread was started with through `t3 thread start`. */
function cliMemory(f) {
  const call = f.cliCalls.find(({ args }) => !args.includes("--help"));
  if (!call) return null;
  const { args, cwd } = call;
  return { cwd, message: args[3], title: after(args, "--title"), modelSelection: { instanceId: after(args, "--provider"), model: after(args, "--model") }, runtimeMode: after(args, "--runtime-mode") };
}
/** Title → modelSelection of every thread init started, through T3's tools or its CLI. */
function allLaunches(f) {
  const launches = Object.fromEntries(f.calls.filter(([tool]) => tool === "t3_thread_launch").map(([, input]) => [input.title, input.modelSelection]));
  if (cliMemory(f)) launches.Memory = cliMemory(f).modelSelection;
  return launches;
}
const mcpMemory = (f) => f.calls.find(([tool, input]) => tool === "t3_thread_launch" && input.title === "Memory")?.[1] ?? null;

test("init with flags creates the coordinator, writes the reminders, then config.json", async () => {
  const f = await setup();
  const rulesFile = join(f.base, "rules.txt");
  await writeFile(rulesFile, "Use pnpm\n- Never touch production\n");
  const streams = io({ env: f.env, cwd: f.folder });
  const code = await main(["init", "--name", "demo", "--rules-file", rulesFile, "--no-memory", "--coordinator", "codex_main", "--yes"], { ...streams, t3: f.t3, run: f.run });
  assert.equal(code, 0, streams.stderr.text);
  const launches = f.calls.filter(([tool]) => tool === "t3_thread_launch");
  assert.deepEqual(launches, [["t3_thread_launch", { projectId: "p-demo", title: "Orchestration", modelSelection: { instanceId: "codex_main", model: "gpt-codex-test" } }]]);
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
  const code = await main(["init", "--name", "demo", "--memory", "--memory-every", "10", "--yes"], { ...streams, t3: f.t3, run: f.run });
  assert.equal(code, 0, streams.stderr.text);
  const library = join(f.home, "projects", "demo", "library");
  assert.match(await readFile(join(library, "MEMORY.md"), "utf8"), /^# demo memory/);
  const memory = cliMemory(f);
  assert.deepEqual(memory.modelSelection, { instanceId: "claude_main", model: "claude-test" });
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
  assert.equal(await main(["init", "--yes"], { ...streams, t3: f.t3, run: f.run }), 1);
  assert.match(streams.stderr.text, /This folder is project old\. Use t3o upgrade\./);
  assert.deepEqual(f.calls, []);
});

test("a T3 project registered under another folder is refused, nothing written", async () => {
  const f = await setup();
  const before = JSON.stringify({ version: 1, projects: [{ name: "old", projectId: "p-demo", repoPath: join(f.base, "elsewhere") }] });
  await writeFile(join(f.home, "config.json"), before);
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(["init", "--name", "demo", "--yes"], { ...streams, t3: f.t3, run: f.run }), 1);
  assert.match(streams.stderr.text, /already registered as old/);
  assert.equal(await readFile(join(f.home, "config.json"), "utf8"), before);
});

test("T3 refusing the coordinator leaves nothing behind and prints the setup prompt", async () => {
  const f = await setup({ launch: () => { throw new Error("forbidden"); } });
  const before = await readFile(join(f.home, "config.json"), "utf8");
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--yes"], { ...streams, t3: f.t3, run: f.run }), 1);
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

test("interactive init asks name, rules, memory, interval, then each instance and its model in order", async () => {
  const f = await setup();
  const streams = io({ env: f.env, cwd: f.folder, tty: true, answers: "\nUse pnpm; Reply in Turkish\ny\n15\ncodex_main\n\n\n\n\ny\n" });
  const code = await main(["init"], { ...streams, t3: f.t3, run: f.run });
  assert.equal(code, 0, streams.stdout.text + streams.stderr.text);
  const prompts = [...streams.stdout.text.matchAll(/(Project name|Project rules|Enable long-term memory|Memory pass every|Coordinator instance|Coordinator model|Memory thread instance|Memory thread model|Memory thread permission level)/g)].map((m) => m[1]);
  assert.deepEqual(prompts, ["Project name", "Project rules", "Enable long-term memory", "Memory pass every", "Coordinator instance", "Coordinator model", "Memory thread instance", "Memory thread model", "Memory thread permission level"]);
  assert.match(streams.stdout.text, /Coordinator model for codex_main \[gpt-codex-test\]/);
  assert.match(streams.stdout.text, /Memory thread model for codex_main \[gpt-codex-test\]/);
  assert.match(streams.stdout.text, /Project name \[demo-app\]/);
  const project = JSON.parse(await readFile(join(f.home, "config.json"), "utf8")).projects[0];
  assert.equal(project.name, "demo-app");
  const memory = cliMemory(f);
  assert.deepEqual(memory.modelSelection, { instanceId: "codex_main", model: "gpt-codex-test" });
  assert.match(memory.message, /everyMs: 900000/);
  assert.match(await readFile(join(f.home, "projects", "demo-app", "worker.md"), "utf8"), /- Use pnpm\n- Reply in Turkish\n$/);
});

test("--coordinator-model and --memory-model are sent as typed, also on different instances", async () => {
  const f = await setup({ threads: [] });
  const streams = io({ env: f.env, cwd: f.folder });
  const code = await main(
    ["init", "--name", "demo", "--memory", "--coordinator", "claude_main", "--coordinator-model", "claude-opus-x", "--memory-provider", "codex_main", "--memory-model", "gpt-y", "--yes"],
    { ...streams, t3: f.t3, run: f.run },
  );
  assert.equal(code, 0, streams.stderr.text);
  const launches = allLaunches(f);
  assert.deepEqual(launches, { Orchestration: { instanceId: "claude_main", model: "claude-opus-x" }, Memory: { instanceId: "codex_main", model: "gpt-y" } });
  assert.match(streams.stdout.text, /Coordinator on claude_main \(claude-opus-x\); memory every 10 min on codex_main \(gpt-y\)/);
});

test("the memory thread on the coordinator's instance gets the coordinator's model", async () => {
  const f = await setup({ threads: [] });
  const streams = io({ env: f.env, cwd: f.folder });
  const code = await main(["init", "--name", "demo", "--memory", "--coordinator-model", "claude-typed", "--yes"], { ...streams, t3: f.t3, run: f.run });
  assert.equal(code, 0, streams.stderr.text);
  const memory = cliMemory(f);
  assert.deepEqual(memory.modelSelection, { instanceId: "claude_main", model: "claude-typed" });
});

test("the default model also comes from a T3 project's defaultModelSelection or another project's threads", async () => {
  const f = await setup({ threads: [] });
  const projects = [
    { id: "p-other", title: "Other", workspaceRoot: f.base + "/x", defaultModelSelection: { instanceId: "claude_main", model: "claude-from-project" } },
    { id: "p-demo", title: "Demo", workspaceRoot: f.folder },
  ];
  const t3 = async (work) =>
    work(async (tool, input) => {
      f.calls.push([tool, input]);
      if (tool === "t3_project_list") return { projects };
      if (tool === "t3_thread_list") return { threads: input.projectId === "p-other" ? [{ threadId: "o", modelSelection: { instanceId: "codex_main", model: "gpt-from-other" } }] : [] };
      return { threadId: `thread-${input.title}`, link: null };
    });
  const streams = io({ env: f.env, cwd: f.folder });
  const code = await main(["init", "--name", "demo", "--memory", "--memory-provider", "codex_main", "--yes"], { ...streams, t3, run: f.run });
  assert.equal(code, 0, streams.stderr.text);
  const launches = allLaunches(f);
  assert.deepEqual(launches, { Orchestration: { instanceId: "claude_main", model: "claude-from-project" }, Memory: { instanceId: "codex_main", model: "gpt-from-other" } });
});

test("without a model and no terminal, init stops before T3 and writes nothing", async () => {
  const f = await setup({ threads: [] });
  const before = await readFile(join(f.home, "config.json"), "utf8");
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--yes"], { ...streams, t3: f.t3, run: f.run }), 2);
  assert.match(streams.stderr.text, /T3 needs a model for claude_main\. Pass --coordinator-model <model>/);
  assert.deepEqual(f.calls.filter(([tool]) => tool === "t3_thread_launch"), []);
  assert.equal(await readFile(join(f.home, "config.json"), "utf8"), before);
  await assert.rejects(readdir(join(f.home, "projects", "demo")));
});

test("without a default, the terminal asks for the model and an empty answer is refused", async () => {
  const f = await setup({ threads: [] });
  const typed = io({ env: f.env, cwd: f.folder, tty: true, answers: "claude-typed\n" });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--coordinator", "claude_main", "--yes"], { ...typed, t3: f.t3, run: f.run }), 0, typed.stderr.text);
  assert.match(typed.stdout.text, /T3 lists no models for claude_main; type the name shown in T3's model picker\.\nCoordinator model for claude_main: /);
  const launch = f.calls.find(([tool]) => tool === "t3_thread_launch")[1];
  assert.deepEqual(launch.modelSelection, { instanceId: "claude_main", model: "claude-typed" });

  const g = await setup({ threads: [] });
  const empty = io({ env: g.env, cwd: g.folder, tty: true, answers: "\n" });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--coordinator", "claude_main", "--yes"], { ...empty, t3: g.t3, run: g.run }), 2);
  assert.match(empty.stderr.text, /T3 needs a model for claude_main/);
  assert.deepEqual(g.calls.filter(([tool]) => tool === "t3_thread_launch"), []);
});

test("T3 being unable to list threads only drops the default", async () => {
  const f = await setup();
  const t3 = async (work) =>
    work(async (tool, input) => {
      if (tool === "t3_thread_list") throw new Error("scope missing");
      return f.t3((call) => call(tool, input));
    });
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--coordinator-model", "m1", "--yes"], { ...streams, t3, run: f.run }), 0, streams.stderr.text);
});

test("in a terminal, --yes takes the default model without asking", async () => {
  const f = await setup();
  const streams = io({ env: f.env, cwd: f.folder, tty: true, answers: "" });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--yes"], { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  assert.doesNotMatch(streams.stdout.text, /Coordinator model for/);
  const launch = f.calls.find(([tool]) => tool === "t3_thread_launch")[1];
  assert.deepEqual(launch.modelSelection, { instanceId: "claude_main", model: "claude-test" });
});

const CAPABILITIES = {
  providers: [
    { instanceId: "claude_main", driver: "claudeAgent", models: [{ slug: "claude-a", name: "Claude A" }, { slug: "claude-test", name: "Claude Test" }] },
    { instanceId: "codex_main", driver: "codex", models: ["gpt-1", "gpt-codex-test"] },
  ],
};

test("in a terminal, instances and models are pick lists from T3, the last used model marked", async () => {
  const f = await setup({ capabilities: CAPABILITIES });
  // name, rules, memory, interval, coordinator instance (1), its model (Enter), memory instance (2), its model (1)
  const streams = io({ env: f.env, cwd: f.folder, tty: true, answers: "\n\ny\n60\n1\n\n2\n1\n\ny\n" });
  const code = await main(["init"], { ...streams, t3: f.t3, run: f.run });
  assert.equal(code, 0, streams.stdout.text + streams.stderr.text);
  assert.match(streams.stdout.text, /Coordinator instance\n  1\) claude_main  claudeAgent  \(default\)\n  2\) codex_main  codex\n/);
  assert.match(streams.stdout.text, /Coordinator model for claude_main\n  1\) claude-a  Claude A\n  2\) claude-test  Claude Test · last used  \(default\)\n  3\) Another model \(type its name\)\n/);
  assert.match(streams.stdout.text, /Memory thread model for codex_main\n  1\) gpt-1\n  2\) gpt-codex-test  last used  \(default\)\n/);
  const launches = allLaunches(f);
  assert.deepEqual(launches, { Orchestration: { instanceId: "claude_main", model: "claude-test" }, Memory: { instanceId: "codex_main", model: "gpt-1" } });
});

test("Another model asks for its name; a last used model T3 no longer lists is still offered first", async () => {
  const f = await setup({ capabilities: { providers: [{ instanceId: "claude_main", driver: "claudeAgent", models: ["claude-new"] }] } });
  const streams = io({ env: f.env, cwd: f.folder, tty: true, answers: "\n3\nclaude-typed\ny\n" });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--coordinator", "claude_main"], { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  assert.match(streams.stdout.text, /  1\) claude-test  last used  \(default\)\n  2\) claude-new\n  3\) Another model/);
  assert.equal(f.calls.find(([tool]) => tool === "t3_thread_launch")[1].modelSelection.model, "claude-typed");
});

test("with --yes and no last used model, T3's first listed model is taken", async () => {
  const f = await setup({ threads: [], capabilities: CAPABILITIES });
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--yes"], { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  assert.deepEqual(f.calls.find(([tool]) => tool === "t3_thread_launch")[1].modelSelection, { instanceId: "claude_main", model: "claude-a" });
});

test("without orchestrator_capabilities the models come from T3's model manifest", async () => {
  const f = await setup({ threads: [] });
  await writeFile(
    join(f.t3Home, "userdata", "model-manifest.json"),
    JSON.stringify({ providers: { codex: { models: [{ slug: "gpt-old", status: "deprecated" }, { slug: "gpt-m", name: "GPT M" }] } }, currentModels: { codex: ["gpt-current"] } }),
  );
  const streams = io({ env: f.env, cwd: f.folder, tty: true, answers: "\n2\ny\n" });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--coordinator", "codex_main"], { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  assert.match(streams.stdout.text, /Coordinator model for codex_main \(from T3's model manifest\)\n  1\) gpt-current  \(default\)\n  2\) gpt-m  GPT M\n  3\) Another/);
  assert.equal(f.calls.find(([tool]) => tool === "t3_thread_launch")[1].modelSelection.model, "gpt-m");
});

test("a pick that is not on the list is refused before T3 is called", async () => {
  const f = await setup({ capabilities: CAPABILITIES });
  const streams = io({ env: f.env, cwd: f.folder, tty: true, answers: "\n9\n" });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--coordinator", "claude_main"], { ...streams, t3: f.t3, run: f.run }), 2);
  assert.match(streams.stderr.text, /9 is not one of the 3 choices/);
  assert.deepEqual(f.calls.filter(([tool]) => tool === "t3_thread_launch"), []);
});

test("a folder no T3 project has offers T3's projects as a pick list", async () => {
  const f = await setup();
  const elsewhere = [{ id: "p-a", title: "Alpha", workspaceRoot: "/nowhere/a" }, { id: "p-b", title: "Beta", workspaceRoot: "/nowhere/b" }];
  const t3 = async (work) =>
    work(async (tool, input) => {
      if (tool === "t3_project_list") return { projects: elsewhere };
      return f.t3((call) => call(tool, input));
    });
  const streams = io({ env: f.env, cwd: f.folder, tty: true, answers: "2\n" });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--coordinator-model", "m", "--yes"], { ...streams, t3, run: f.run }), 0, streams.stderr.text);
  assert.match(streams.stdout.text, /Which one is it\?\n  1\) Alpha  \/nowhere\/a  \(default\)\n  2\) Beta  \/nowhere\/b\n/);
  assert.equal(f.calls.find(([tool]) => tool === "t3_thread_launch")[1].projectId, "p-b");
});

// T3's driver names for OpenCode and Antigravity are not verified; any enabled instance counts.
const MANY = {
  providerInstances: {
    claude_main: { driver: "claudeAgent", config: {} },
    codex_main: { driver: "codex", config: {} },
    opencode_main: { driver: "opencode", displayName: "OpenCode", config: {} },
    agy_main: { driver: "antigravity", config: {} },
    off_main: { driver: "opencode", enabled: false, config: {} },
  },
};

test("the memory thread can run on OpenCode or Antigravity; the coordinator stays on Claude or Codex", async () => {
  const f = await setup({ settings: MANY, threads: [] });
  // name, rules, memory, interval, coordinator instance, its model, memory instance, its model
  const streams = io({ env: f.env, cwd: f.folder, tty: true, answers: "\n\ny\n30\n1\nclaude-x\n3\nopencode/gpt-oss\n\ny\n" });
  assert.equal(await main(["init"], { ...streams, t3: f.t3, run: f.run }), 0, streams.stdout.text + streams.stderr.text);
  assert.match(streams.stdout.text, /Coordinator instance\n  1\) claude_main  claudeAgent  \(default\)\n  2\) codex_main  codex\nPick/);
  assert.match(
    streams.stdout.text,
    /Memory thread instance\n  1\) claude_main  claudeAgent  \(default\)\n  2\) codex_main  codex\n  3\) opencode_main  OpenCode · opencode · not yet tried live\n  4\) agy_main  antigravity · untested\nPick/,
  );
  assert.match(streams.stdout.text, /A memory thread on OpenCode has not been tried live yet: it needs T3's tools/);
  assert.match(streams.stdout.text, /Check its first answer: it should give a schedule id/);
  const memory = cliMemory(f);
  assert.deepEqual(memory.modelSelection, { instanceId: "opencode_main", model: "opencode/gpt-oss" });
  assert.match(memory.message, /No schedule_task in this thread/);
  assert.match(memory.message, /server prefix/);
  assert.equal(JSON.parse(await readFile(join(f.home, "config.json"), "utf8")).projects[0].memoryThreadId, "thread-Memory");
});

test("--memory-provider takes an Antigravity instance; a disabled one and the coordinator flag are refused", async () => {
  const f = await setup({ settings: MANY, threads: [] });
  const ok = io({ env: f.env, cwd: f.folder });
  const args = ["init", "--name", "demo", "--memory", "--coordinator-model", "c", "--memory-model", "gemini-3"];
  assert.equal(await main([...args, "--memory-provider", "agy_main", "--yes"], { ...ok, t3: f.t3, run: f.run }), 0, ok.stderr.text);
  assert.match(ok.stdout.text, /A memory thread on antigravity has not been tried/);
  const memory = cliMemory(f);
  assert.deepEqual(memory.modelSelection, { instanceId: "agy_main", model: "gemini-3" });

  const g = await setup({ settings: MANY, threads: [] });
  const off = io({ env: g.env, cwd: g.folder });
  assert.equal(await main([...args, "--memory-provider", "off_main", "--yes"], { ...off, t3: g.t3, run: g.run }), 2);
  assert.match(off.stderr.text, /No enabled instance off_main in T3's settings \(memory\)/);
  const coord = io({ env: g.env, cwd: g.folder });
  assert.equal(await main(["init", "--name", "demo", "--no-memory", "--coordinator", "opencode_main", "--coordinator-model", "c", "--yes"], { ...coord, t3: g.t3, run: g.run }), 2);
  assert.match(coord.stderr.text, /No enabled Claude or Codex instance opencode_main/);
  assert.deepEqual(g.calls.filter(([tool]) => tool === "t3_thread_launch"), []);
});

test("a memory thread on Claude or Codex prints no untested note", async () => {
  const f = await setup({ settings: MANY });
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(["init", "--name", "demo", "--memory", "--memory-provider", "codex_main", "--yes"], { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  assert.doesNotMatch(streams.stdout.text, /not been tried|Check its first answer/);
});

const MEMORY_ARGS = ["init", "--name", "demo", "--memory", "--yes"];
const registered = async (f) => JSON.parse(await readFile(join(f.home, "config.json"), "utf8")).projects[0];

test("the memory thread is started with full access by default, through the t3 CLI", async () => {
  const f = await setup();
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(MEMORY_ARGS, { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  const memory = cliMemory(f);
  assert.deepEqual(f.cliCalls.at(-1).args.slice(0, 3), ["thread", "start", "."]);
  assert.equal(memory.cwd, f.folder);
  assert.equal(memory.title, "Memory");
  assert.equal(memory.runtimeMode, undefined);
  assert.equal(mcpMemory(f), null);
  assert.equal((await registered(f)).memoryThreadId, "thread-Memory");
  assert.match(streams.stdout.text, /memory every 10 min on claude_main \(claude-test\), Full access;/);
  assert.match(streams.stdout.text, /Memory thread permission: Full access\./);
  const launch = f.calls.find(([tool]) => tool === "t3_thread_launch")[1];
  assert.equal(launch.title, "Orchestration");
  assert.equal("runtimeMode" in launch, false);
});

test("a t3 CLI with --runtime-mode gets the chosen level", async () => {
  const f = await setup({ help: HELP_WITH_MODE });
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main([...MEMORY_ARGS, "--memory-access", "auto-accept-edits"], { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  assert.equal(cliMemory(f).runtimeMode, "auto-accept-edits");
  assert.match(streams.stdout.text, /Memory thread permission: Auto-accept edits\./);
});

test("--memory-access supervised launches through T3's tools with approval-required", async () => {
  const f = await setup();
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main([...MEMORY_ARGS, "--memory-access", "supervised"], { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  assert.equal(mcpMemory(f).runtimeMode, "approval-required");
  assert.deepEqual(f.cliCalls, []);
  assert.doesNotMatch(streams.stdout.text, /permission picker/);
});

test("without --runtime-mode, a level below full access is never widened to the project's default", async () => {
  const f = await setup();
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main([...MEMORY_ARGS, "--memory-access", "auto"], { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  assert.equal(cliMemory(f), null);
  assert.equal(mcpMemory(f).runtimeMode, "approval-required");
  assert.match(streams.stdout.text, /opened as Supervised[^\n]*pick Auto in its permission picker/);
});

test("a t3 CLI without thread start falls back to Supervised and says how to change it", async () => {
  const f = await setup({ help: null });
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(MEMORY_ARGS, { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  assert.equal(mcpMemory(f).runtimeMode, "approval-required");
  assert.match(streams.stdout.text, /opened as Supervised[^\n]*pick Full access in its permission picker/);
  assert.equal((await registered(f)).memoryThreadId, "thread-Memory");
});

test("a failed thread start that left no thread falls back once", async () => {
  const f = await setup({ start: () => ({ code: 1, stdout: "", stderr: "boom" }) });
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(MEMORY_ARGS, { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  assert.equal(mcpMemory(f).runtimeMode, "approval-required");
  assert.match(streams.stdout.text, /t3 thread start failed: boom/);
});

test("a failed thread start that did create the thread does not create a second one", async () => {
  for (const printsId of [true, false]) {
    const f = await setup({
      start: ({ thread, started }) => {
        started.push(thread);
        return { code: 1, stdout: printsId ? JSON.stringify({ threadId: thread.threadId }) : "", stderr: "timed out" };
      },
    });
    const streams = io({ env: f.env, cwd: f.folder });
    assert.equal(await main(MEMORY_ARGS, { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
    assert.equal(mcpMemory(f), null);
    assert.equal((await registered(f)).memoryThreadId, "thread-Memory");
    assert.match(streams.stderr.text, /t3 thread start reported an error \(timed out\)/);
  }
});

test("a thread that did not get the chosen level is reported", async () => {
  const f = await setup({ projectMode: "approval-required" });
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main(MEMORY_ARGS, { ...streams, t3: f.t3, run: f.run }), 0, streams.stderr.text);
  assert.match(streams.stdout.text, /opened as Supervised[^\n]*pick Full access in its permission picker/);
});

test("the permission level is a pick list with full access marked", async () => {
  const f = await setup({ help: HELP_WITH_MODE });
  // name, rules, memory, interval, coordinator instance, its model, memory instance, its model, level (3), confirm
  const streams = io({ env: f.env, cwd: f.folder, tty: true, answers: "\n\ny\n30\n\n\n\n\n3\ny\n" });
  assert.equal(await main(["init"], { ...streams, t3: f.t3, run: f.run }), 0, streams.stdout.text + streams.stderr.text);
  assert.match(
    streams.stdout.text,
    /Memory thread permission level\n  1\) Full access[^\n]*\(default\)\n  2\) Auto[^\n]*\n  3\) Auto-accept edits[^\n]*\n  4\) Supervised[^\n]*\nPick/,
  );
  assert.equal(cliMemory(f).runtimeMode, "auto-accept-edits");
});

test("an unknown --memory-access is refused before anything is created", async () => {
  const f = await setup();
  const streams = io({ env: f.env, cwd: f.folder });
  assert.equal(await main([...MEMORY_ARGS, "--memory-access", "root"], { ...streams, t3: f.t3, run: f.run }), 2);
  assert.match(streams.stderr.text, /--memory-access takes full-access, auto, auto-accept-edits or approval-required/);
  assert.deepEqual(f.calls.filter(([tool]) => tool === "t3_thread_launch"), []);
});
