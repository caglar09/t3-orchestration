import assert from "node:assert/strict";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { confirm, ConfirmationNeeded } from "../confirm.mjs";
import { createContext } from "../context.mjs";
import { resolveProjects } from "../scope.mjs";
import { fixture, io } from "./helpers.mjs";

async function setup() {
  const f = await fixture();
  const a = join(f.base, "a");
  const b = join(f.base, "b");
  const outer = join(f.base, "r");
  const inner = join(outer, "pkg");
  for (const dir of [join(a, "src"), b, join(inner, "x"), join(f.base, "elsewhere")]) await mkdir(dir, { recursive: true });
  const projects = [
    { name: "a", repoPath: a },
    { name: "b", repoPath: b },
    { name: "outer", repoPath: outer },
    { name: "inner", repoPath: inner },
    { name: "unlinked" },
  ];
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(f.home, "config.json"), JSON.stringify({ version: 1, projects }));
  const at = (cwd) => createContext({ env: f.env, cwd });
  return { f, a, b, inner, at, names: (result) => result.projects.map((p) => p.name) };
}

test("the folder's project is picked, the deepest one when nested", async () => {
  const { a, inner, at, names } = await setup();
  const result = await resolveProjects(at(join(a, "src")), {}, { outside: "all" });
  assert.deepEqual(names(result), ["a"]);
  assert.equal(result.reason, "folder");
  assert.deepEqual(names(await resolveProjects(at(join(inner, "x")), {}, { outside: "all" })), ["inner"]);
});

test("a symlinked folder still matches its project", async () => {
  const { f, a, at, names } = await setup();
  const link = join(f.base, "link");
  await symlink(a, link);
  assert.deepEqual(names(await resolveProjects(at(join(link, "src")), {}, { outside: "error" })), ["a"]);
});

test("outside every project: all, error or new", async () => {
  const { f, at, names } = await setup();
  const context = at(join(f.base, "elsewhere"));
  const all = await resolveProjects(context, {}, { outside: "all" });
  assert.deepEqual(names(all), ["a", "b", "outer", "inner", "unlinked"]);
  assert.equal(all.reason, "outside");
  await assert.rejects(resolveProjects(context, {}, { outside: "error" }), { message: "Not inside a registered project. Use --project <name> or --all.", exitCode: 2 });
  assert.deepEqual(await resolveProjects(context, {}, { outside: "new" }), { projects: [], reason: "new" });
});

test("--project and --all win over the folder", async () => {
  const { a, at, names } = await setup();
  const context = at(a);
  assert.deepEqual(names(await resolveProjects(context, { project: "b" }, { outside: "error" })), ["b"]);
  assert.equal((await resolveProjects(context, { all: true }, { outside: "error" })).projects.length, 5);
  await assert.rejects(resolveProjects(context, { project: "zzz" }, { outside: "error" }), { message: "Unknown project: zzz", exitCode: 2 });
});

test("confirm needs a terminal or --yes", async () => {
  const quiet = createContext({ ...io(), env: {}, cwd: "/" });
  await assert.rejects(confirm(quiet, "Go?", { yes: false }), ConfirmationNeeded);
  assert.equal(await confirm(quiet, "Go?", { yes: true }), true);
  const yes = createContext({ ...io({ tty: true, answers: "y\n" }), env: {}, cwd: "/" });
  assert.equal(await confirm(yes, "Go?", {}), true);
  const no = createContext({ ...io({ tty: true, answers: "\n" }), env: {}, cwd: "/" });
  assert.equal(await confirm(no, "Go?", {}), false);
});
