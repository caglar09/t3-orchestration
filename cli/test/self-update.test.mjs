import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { BEGIN } from "../../codex/setup.mjs";
import { exec } from "../context.mjs";
import { main } from "../main.mjs";
import { fixture, io, tempDir } from "./helpers.mjs";

const git = async (cwd, ...args) => {
  const result = await exec("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.trim();
};

/** A bare upstream, the clone used as plugin root, and a second clone to push new commits from. */
async function repos() {
  const base = await tempDir();
  const upstream = join(base, "upstream.git");
  const clone = join(base, "clone");
  const other = join(base, "other");
  await exec("git", ["init", "--bare", "-b", "main", upstream]);
  await exec("git", ["clone", upstream, other]);
  await mkdir(join(other, "templates"), { recursive: true });
  await writeFile(join(other, "templates", "coordinator.md"), "v1\n");
  await writeFile(join(other, "package.json"), "{}\n");
  await git(other, "add", ".");
  await git(other, "commit", "-m", "one");
  await git(other, "push", "origin", "HEAD:main");
  await exec("git", ["clone", upstream, clone]);
  const push = async (file, text) => {
    await writeFile(join(other, file), text);
    await git(other, "add", ".");
    await git(other, "commit", "-m", `change ${file}`);
    await git(other, "push", "origin", "HEAD:main");
  };
  return { clone, push };
}

/** Real git; fake npm and fake t3o (the clone has no bin/t3o.mjs); records interactive runs. */
function runner({ preview = "alpha: coordinator.md: item to add\n" } = {}) {
  const calls = [];
  const run = async (command, args, options) => {
    if (command === "git") return exec(command, args, options);
    calls.push([command, ...args]);
    if (args[0]?.endsWith("t3o.mjs")) return { code: 0, stdout: preview, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const interactive = async (command, args) => (calls.push([command, ...args]), 0);
  return { calls, run, interactive };
}

test("local changes or a detached HEAD stop before git pull", async () => {
  const { clone, push } = await repos();
  await push("templates/coordinator.md", "v2\n");
  const f = await fixture();
  const fake = runner();
  await writeFile(join(clone, "dirty.txt"), "x");
  let streams = io({ env: f.env, cwd: f.base });
  assert.equal(await main(["self-update"], { ...streams, pluginRoot: clone, run: fake.run, interactive: fake.interactive }), 1);
  assert.match(streams.stderr.text, /The clone has local changes; commit or stash them first\./);
  const { rm } = await import("node:fs/promises");
  await rm(join(clone, "dirty.txt"));
  const head = await git(clone, "rev-parse", "HEAD");
  await git(clone, "checkout", "--detach");
  streams = io({ env: f.env, cwd: f.base });
  assert.equal(await main(["self-update"], { ...streams, pluginRoot: clone, run: fake.run, interactive: fake.interactive }), 1);
  assert.match(streams.stderr.text, /not on a branch/);
  assert.equal(await git(clone, "rev-parse", "HEAD"), head);
});

test("a template change is pulled and listed; no npm install; non-TTY stops after the dry run", async () => {
  const { clone, push } = await repos();
  await push("templates/coordinator.md", "v2\n");
  const f = await fixture();
  const fake = runner();
  const streams = io({ env: f.env, cwd: f.base });
  assert.equal(await main(["self-update"], { ...streams, pluginRoot: clone, run: fake.run, interactive: fake.interactive }), 0);
  assert.equal(await readFile(join(clone, "templates", "coordinator.md"), "utf8"), "v2\n");
  assert.match(streams.stdout.text, /Updated [0-9a-f]{7}\.\.[0-9a-f]{7}/);
  assert.match(streams.stdout.text, /Template changes:\n {2}templates\/coordinator\.md/);
  assert.match(streams.stdout.text, /item to add/);
  assert.match(streams.stdout.text, /Run "t3o upgrade --all" to apply\./);
  assert.equal(fake.calls.some(([command]) => command === "npm"), false);
  assert.deepEqual(fake.calls.map((call) => call.slice(2)), [["upgrade", "--all", "--dry-run"]]);
});

test("package.json changed runs npm install; installed Codex is set up again; --yes applies", async () => {
  const { clone, push } = await repos();
  await push("package.json", '{"x":1}\n');
  const f = await fixture();
  const codexHome = join(f.base, "codex");
  await mkdir(codexHome);
  await writeFile(join(codexHome, "config.toml"), `${BEGIN}\n`);
  await writeFile(join(codexHome, "hooks.json"), '{"server": "t3o"}');
  await writeFile(join(f.t3Home, "userdata", "settings.json"), JSON.stringify({ providerInstances: { c: { driver: "codex", config: { homePath: codexHome } } } }));
  const fake = runner();
  const streams = io({ env: f.env, cwd: f.base });
  assert.equal(await main(["self-update", "--yes"], { ...streams, pluginRoot: clone, run: fake.run, interactive: fake.interactive }), 0);
  assert.deepEqual(fake.calls.map((call) => call.slice(call[0] === "npm" ? 0 : 1).map((part) => part.replace(clone, "<clone>"))), [
    ["npm", "install"],
    ["<clone>/codex/setup.mjs", "install"],
    ["<clone>/bin/t3o.mjs", "upgrade", "--all", "--dry-run"],
    ["<clone>/bin/t3o.mjs", "upgrade", "--all", "--yes"],
  ]);
});

test("already up to date runs nothing else", async () => {
  const { clone } = await repos();
  const f = await fixture();
  const fake = runner();
  const streams = io({ env: f.env, cwd: f.base });
  assert.equal(await main(["self-update"], { ...streams, pluginRoot: clone, run: fake.run, interactive: fake.interactive }), 0);
  assert.match(streams.stdout.text, /Already up to date\./);
  assert.deepEqual(fake.calls, []);
});
