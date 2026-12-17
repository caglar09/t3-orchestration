import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { BEGIN } from "../../codex/setup.mjs";
import { loaderPath, loaderSource } from "../../opencode/setup.mjs";
import { runChecks } from "../commands/doctor.mjs";
import { main } from "../main.mjs";
import { ROOT, fixture, io } from "./helpers.mjs";

const okRun = async (command, args) => {
  if (command === "sh") return { code: 1, stdout: "", stderr: "" };
  if (/python/.test(command)) return { code: 0, stdout: "Python 3.12.1\n", stderr: "" };
  if (command === "t3") return { code: 0, stdout: "t3 1.0.0\n", stderr: "" };
  if (command === "git") return { code: 0, stdout: args.includes("--count") ? "2\n" : "", stderr: "" };
  return { code: 0, stdout: "", stderr: "" };
};

/** A machine where everything is set up: T3 running, token, Claude + Codex + OpenCode, one project. */
async function good({ claudeArgs = ["--plugin-dir", ROOT], shadow = false, repo = true } = {}) {
  const projects = [{ name: "a", projectId: "pa", libraryPath: null, repoPath: null }];
  const f = await fixture(projects);
  const codexHome = join(f.base, "codex");
  const shadowHome = join(f.base, "codex-shadow");
  const opencode = join(f.base, "opencode");
  const repoPath = join(f.base, "repo-a");
  await mkdir(repoPath);
  if (repo) projects[0].repoPath = repoPath;
  await writeFile(join(f.home, "config.json"), JSON.stringify({ version: 1, projects }));
  await mkdir(codexHome);
  await writeFile(join(codexHome, "config.toml"), `${BEGIN}\n`);
  await writeFile(join(codexHome, "hooks.json"), `{"server": "t3o"}`);
  await mkdir(join(opencode, "plugins"), { recursive: true });
  await writeFile(loaderPath(opencode), loaderSource());
  await writeFile(join(f.t3Home, "userdata", "server-runtime.json"), JSON.stringify({ origin: "http://127.0.0.1:1" }));
  await writeFile(join(f.home, "t3-token"), "tok\n");
  await writeFile(
    join(f.t3Home, "userdata", "settings.json"),
    JSON.stringify({
      providerInstances: {
        claude_main: { driver: "claudeAgent", config: { launchArgs: claudeArgs } },
        codex_main: { driver: "codex", config: { homePath: codexHome, ...(shadow ? { shadowHomePath: shadowHome } : {}) } },
      },
    }),
  );
  await mkdir(join(f.home, "projects", "a"), { recursive: true });
  await writeFile(join(f.home, "projects", "a", "coordinator.md"), "x");
  await writeFile(join(f.home, "projects", "a", "worker.md"), "x");
  const env = { ...f.env, OPENCODE_CONFIG_DIR: opencode };
  return { ...f, env, options: { env, cwd: f.base, t3: async (work) => work(async () => ({ projects: [] })), run: okRun } };
}

const byId = (checks) => Object.fromEntries(checks.map((check) => [check.id, check]));

test("everything set up: every line is ok, exit 0", async () => {
  const f = await good();
  const streams = io({ env: f.env, cwd: f.base });
  const code = await main(["doctor"], { ...f.options, ...streams });
  assert.equal(code, 0, streams.stdout.text);
  const lines = streams.stdout.text.split("\n").filter((line) => /^(ok|warn|error) /.test(line));
  assert.ok(lines.length >= 10, streams.stdout.text);
  assert.deepEqual(lines.filter((line) => !line.startsWith("ok ")), []);
  assert.match(streams.stdout.text, /alias t3o='node .*bin\/t3o\.mjs'/);
});

test("T3 not running is an error with exit 1", async () => {
  const f = await good();
  const { rm } = await import("node:fs/promises");
  await rm(join(f.t3Home, "userdata", "server-runtime.json"));
  const streams = io({ env: f.env, cwd: f.base });
  assert.equal(await main(["doctor"], { ...f.options, ...streams }), 1);
  assert.match(streams.stdout.text, /^error t3-running +T3 Code is not running\./m);
});

test("a Claude instance without --plugin-dir is an error with a fix", async () => {
  const f = await good({ claudeArgs: "--verbose" });
  const { createContext } = await import("../context.mjs");
  const checks = byId(await runChecks(createContext(f.options), {}));
  assert.equal(checks["claude-plugin-dir"].ok, false);
  assert.equal(checks["claude-plugin-dir"].level, "error");
  assert.equal(checks["claude-plugin-dir"].fix, "t3o install claude");
});

test("a Codex shadow home without hooks is a warning only", async () => {
  const f = await good({ shadow: true });
  const streams = io({ env: f.env, cwd: f.base });
  assert.equal(await main(["doctor"], { ...f.options, ...streams }), 0);
  assert.match(streams.stdout.text, /^warn  codex-shadow-homes/m);
});

test("an unlinked project is a warning with the link command", async () => {
  const f = await good({ repo: false });
  const { createContext } = await import("../context.mjs");
  const check = byId(await runChecks(createContext(f.options), {}))["project-repo"];
  assert.equal(check.level, "warn");
  assert.equal(check.fix, "t3o projects link --project a");
});

test("clone-behind runs only with --online; --json prints the checks", async () => {
  const f = await good();
  const { createContext } = await import("../context.mjs");
  assert.equal(byId(await runChecks(createContext(f.options), {}))["clone-behind"], undefined);
  const online = byId(await runChecks(createContext(f.options), { online: true }))["clone-behind"];
  assert.equal(online.level, "warn");
  assert.match(online.message, /2 commits behind/);
  const streams = io({ env: f.env, cwd: f.base });
  await main(["doctor", "--json"], { ...f.options, ...streams });
  assert.ok(Array.isArray(JSON.parse(streams.stdout.text)));
});
