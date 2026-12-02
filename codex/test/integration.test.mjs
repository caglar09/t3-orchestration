import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { doctor } from "../scripts/doctor.mjs";
import { getProjectStatus, initProject, installT3Hook, uninstallProject } from "../src/cli.mjs";
import { inspectIntegration, tokenizeCommand } from "../src/integration.mjs";

const tempDirs = [];
function makeTempDir() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3o-int-")));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function setup() {
  const base = makeTempDir();
  const repo = path.join(base, "app");
  fs.mkdirSync(repo);
  const pluginRoot = path.join(base, "plugin");
  fs.mkdirSync(path.join(pluginRoot, "src"), { recursive: true });
  fs.mkdirSync(path.join(pluginRoot, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, "src", "mcp.mjs"), "");
  fs.writeFileSync(path.join(pluginRoot, "hooks", "context.mjs"), "");
  fs.writeFileSync(path.join(pluginRoot, "hooks", "t3-context.mjs"), "");
  const nodeExec = process.execPath;
  return { base, repo, pluginRoot, nodeExec, configPath: path.join(base, "home", "config.json") };
}

test("tokenizeCommand honors shell quoting", () => {
  assert.deepEqual(tokenizeCommand(`'/a b/node' '/it'\\''s/x.mjs' --project 'p'`), ["/a b/node", "/it's/x.mjs", "--project", "p"]);
});

test("status reports none, then full after init", () => {
  const { repo, pluginRoot, nodeExec, configPath } = setup();
  assert.equal(getProjectStatus({ targetDir: repo, configPath }).integration, "none");
  initProject({ targetDir: repo, configPath, pluginRoot, nodeExec });
  const status = getProjectStatus({ targetDir: repo, configPath });
  assert.equal(status.integration, "full");
  assert.deepEqual(status.issues, []);
});

test("T3-hook-only without T3 registration is partial with actionable issues", () => {
  const { repo, pluginRoot, nodeExec, configPath } = setup();
  installT3Hook({ targetDir: repo, pluginRoot, nodeExec });
  const status = getProjectStatus({
    targetDir: repo,
    configPath,
    t3ConfigPath: path.join(repo, "none.json"),
    t3RoutingPath: path.join(repo, "none2.json"),
  });
  assert.equal(status.t3HookConfigured, true);
  assert.equal(status.integration, "partial");
  assert.equal(status.mode, "t3");
  assert.ok(status.issues.some((i) => i.includes("not registered")));
});

test("T3-only setup (hook + T3 registration + routing, no standalone bridge) is full", () => {
  const { repo, base, pluginRoot, nodeExec, configPath } = setup();
  installT3Hook({ targetDir: repo, pluginRoot, nodeExec });
  const t3ConfigPath = path.join(base, "t3config.json");
  const t3RoutingPath = path.join(base, "t3routing.json");
  fs.writeFileSync(t3ConfigPath, JSON.stringify({ version: 1, projects: [{ name: "app", projectId: "p1", coordinatorThreadId: "c1" }] }));
  fs.writeFileSync(t3RoutingPath, JSON.stringify({ version: 1, projects: { app: { tiers: { simple: { instanceId: "codex" } } } } }));
  const status = getProjectStatus({ targetDir: repo, configPath, t3ConfigPath, t3RoutingPath });
  assert.equal(status.mode, "t3");
  assert.equal(status.integration, "full");
  assert.deepEqual(status.issues, []);
});

test("stale absolute paths are flagged as partial", () => {
  const { repo, pluginRoot, nodeExec, configPath } = setup();
  initProject({ targetDir: repo, configPath, pluginRoot, nodeExec });
  fs.rmSync(pluginRoot, { recursive: true, force: true });
  const report = inspectIntegration({ root: repo, project: getProjectStatus({ targetDir: repo, configPath }).project });
  assert.equal(report.integration, "partial");
  assert.ok(report.mcp.missingPaths.length > 0);
  assert.ok(report.hooks.missingPaths.length > 0);
});

test("--portable writes bare node instead of a machine-specific binary path", () => {
  const { repo, pluginRoot, configPath } = setup();
  initProject({ targetDir: repo, configPath, pluginRoot, nodeExec: "/Users/x/.hermes/node/bin/node", portable: true });
  const toml = fs.readFileSync(path.join(repo, ".codex", "config.toml"), "utf8");
  const hooks = fs.readFileSync(path.join(repo, ".codex", "hooks.json"), "utf8");
  assert.ok(toml.includes('command = "node"'));
  assert.ok(!toml.includes(".hermes") && !hooks.includes(".hermes"));
  installT3Hook({ targetDir: repo, pluginRoot, nodeExec: "/Users/x/.hermes/node/bin/node", portable: true });
  assert.ok(!fs.readFileSync(path.join(repo, ".codex", "hooks.json"), "utf8").includes(".hermes"));
});

test("uninstall also removes the T3 reminder hook", () => {
  const { repo, pluginRoot, nodeExec, configPath } = setup();
  initProject({ targetDir: repo, configPath, pluginRoot, nodeExec });
  installT3Hook({ targetDir: repo, pluginRoot, nodeExec });
  const res = uninstallProject({ targetDir: repo, configPath });
  assert.equal(res.hookRemoved, true);
  assert.equal(fs.existsSync(path.join(repo, ".codex", "hooks.json")), false);
});

test("doctor adds project_integration check only when projectDir is given", async () => {
  const { repo, pluginRoot, nodeExec, configPath } = setup();
  installT3Hook({ targetDir: repo, pluginRoot, nodeExec });
  const exec = async () => ({ exitCode: 0, stdout: "codex-cli 0.1.0", stderr: "" });
  const without = await doctor({ exec, configPath, checkMemory: false });
  assert.ok(!without.checks.some((c) => c.name === "project_integration"));
  const withDir = await doctor({
    exec, configPath, checkMemory: false, projectDir: repo,
    t3Paths: { t3ConfigPath: path.join(repo, "none.json"), t3RoutingPath: path.join(repo, "none2.json") },
  });
  const check = withDir.checks.find((c) => c.name === "project_integration");
  assert.equal(check.ok, false);
  assert.equal(check.integration, "partial");
});
