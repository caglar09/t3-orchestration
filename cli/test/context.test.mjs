import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createContext, readConfig, writeConfig } from "../context.mjs";
import { tempDir } from "./helpers.mjs";

test("paths come from T3O_HOME and T3CODE_HOME, else the defaults", () => {
  const set = createContext({ env: { T3O_HOME: "/x", T3CODE_HOME: "/y" }, cwd: "/" });
  assert.equal(set.home, "/x");
  assert.equal(set.t3Home, "/y");
  const unset = createContext({ env: {}, cwd: "/" });
  assert.equal(unset.home, join(homedir(), ".t3-orchestration"));
  assert.equal(unset.t3Home, join(homedir(), ".t3"));
});

test("a missing config.json reads as no projects", async () => {
  const context = createContext({ env: { T3O_HOME: await tempDir() }, cwd: "/" });
  assert.deepEqual(await readConfig(context), { version: 1, projects: [] });
});

test("an invalid config.json is an error and stays as it is", async () => {
  const home = await tempDir();
  await writeFile(join(home, "config.json"), "{not json");
  const context = createContext({ env: { T3O_HOME: home }, cwd: "/" });
  await assert.rejects(readConfig(context), { message: `config.json is not valid JSON: ${join(home, "config.json")}` });
  assert.equal(await readFile(join(home, "config.json"), "utf8"), "{not json");
});

test("writeConfig backs up, writes atomically and leaves no temp file", async () => {
  const home = await tempDir();
  await writeFile(join(home, "config.json"), '{"version":1,"projects":[]}');
  const context = createContext({ env: { T3O_HOME: home }, cwd: "/" });
  await writeConfig(context, { version: 1, projects: [{ name: "a" }] });
  assert.equal(await readFile(join(home, "config.json"), "utf8"), '{\n  "version": 1,\n  "projects": [\n    {\n      "name": "a"\n    }\n  ]\n}\n');
  assert.equal(await readFile(join(home, "config.json.bak"), "utf8"), '{"version":1,"projects":[]}');
  assert.deepEqual((await readdir(home)).filter((name) => name.includes("tmp")), []);
});
