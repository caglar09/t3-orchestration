import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { BIN, ROOT, runBin } from "./helpers.mjs";

test("--version prints version, short commit and plugin root", () => {
  const result = runBin(["--version"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout.trim(), new RegExp(`^t3o \\d+\\.\\d+\\.\\d+ \\(([0-9a-f]{7,}|unknown)\\) ${ROOT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
});

test("--help and no command list every command", () => {
  for (const args of [["--help"], []]) {
    const result = runBin(args);
    assert.equal(result.code, 0);
    for (const name of ["doctor", "install", "uninstall", "self-update", "accounts", "probe", "projects", "init", "upgrade", "memory", "rules"]) {
      assert.match(result.stdout, new RegExp(`^  ${name} `, "m"), name);
    }
  }
});

test("an unknown command is a usage error", () => {
  const result = runBin(["nope"]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /Unknown command: nope/);
});

test("the entry point is an executable node script", async () => {
  assert.match(await readFile(BIN, "utf8"), /^#!\/usr\/bin\/env node\n/);
  assert.ok((await stat(BIN)).mode & 0o111);
});

test("package.json declares the bin, engines and the plugin's version", async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  const plugin = JSON.parse(await readFile(join(ROOT, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(pkg.bin.t3o, "bin/t3o.mjs");
  assert.equal(pkg.engines.node, ">=22");
  assert.equal(pkg.version, plugin.version);
});

test("every `t3o <word>` in the docs is a registered command", async () => {
  const { readFile } = await import("node:fs/promises");
  const { COMMANDS } = await import("../main.mjs");
  const { join } = await import("node:path");
  const { ROOT } = await import("./helpers.mjs");
  for (const file of ["README.md", "llms.txt", "skills/setup/SKILL.md"]) {
    const text = await readFile(join(ROOT, file), "utf8");
    for (const [, word] of text.matchAll(/`t3o ([a-z][a-z-]*)/g)) {
      assert.ok(COMMANDS[word], `${file}: t3o ${word} is not a command`);
    }
  }
});
