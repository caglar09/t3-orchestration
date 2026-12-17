import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { main } from "../main.mjs";
import { fixture, io, runBin } from "./helpers.mjs";

async function setup() {
  const f = await fixture();
  const a = join(f.base, "a");
  await mkdir(join(a, "src"), { recursive: true });
  await mkdir(join(f.base, "b"), { recursive: true });
  await writeFile(join(f.home, "config.json"), JSON.stringify({ version: 1, projects: [
    { name: "a", projectId: "pa", repoPath: a, coordinatorThreadId: "ca" },
    { name: "b", projectId: "pb", coordinatorThreadId: "cb" },
  ] }));
  const config = async () => JSON.parse(await readFile(join(f.home, "config.json"), "utf8"));
  return { f, a, config };
}

test("projects lists each project, marks this folder's and the unlinked ones", async () => {
  const { f, a } = await setup();
  const result = runBin(["projects"], { env: f.env, cwd: join(a, "src") });
  assert.equal(result.code, 0);
  assert.match(result.stdout, new RegExp(`^\\* a  ${a}$`, "m"));
  assert.match(result.stdout, /^  b  not linked$/m);
  const json = JSON.parse(runBin(["projects", "--json"], { env: f.env, cwd: a }).stdout);
  assert.deepEqual(json.map((p) => [p.name, p.linked, p.here, p.repoExists]), [["a", true, true, true], ["b", false, false, false]]);
});

test("projects link sets repoPath and keeps everything else", async () => {
  const { f, config } = await setup();
  const result = runBin(["projects", "link", "--project", "b", "--path", join(f.base, "b")], { env: f.env, cwd: f.base });
  assert.equal(result.code, 0, result.stderr);
  const next = await config();
  assert.equal(next.projects[1].repoPath, join(f.base, "b"));
  assert.equal(next.projects[1].coordinatorThreadId, "cb");
  assert.equal(next.projects[0].repoPath, join(f.base, "a"));
  assert.ok(await readFile(join(f.home, "config.json.bak"), "utf8"));
});

test("projects link refuses a folder used by another project or missing", async () => {
  const { f, a, config } = await setup();
  const used = runBin(["projects", "link", "--project", "b", "--path", a], { env: f.env, cwd: f.base });
  assert.equal(used.code, 1);
  assert.match(used.stderr, /Already linked to a/);
  const missing = runBin(["projects", "link", "--project", "b", "--path", join(f.base, "nope")], { env: f.env, cwd: f.base });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /No such folder/);
  assert.equal((await config()).projects[1].repoPath, undefined);
});

test("projects link without --project offers the only unlinked project for this folder", async () => {
  const { f, config } = await setup();
  const result = runBin(["projects", "link", "--yes"], { env: f.env, cwd: join(f.base, "b") });
  assert.equal(result.code, 0, result.stderr);
  assert.equal((await config()).projects[1].repoPath, join(f.base, "b"));
});

test("projects link --from-t3 proposes T3's folders and writes after one yes", async () => {
  const { f, config } = await setup();
  const t3 = async (work) => work(async (tool) => {
    assert.equal(tool, "t3_project_list");
    return { projects: [{ id: "pb", title: "B", workspaceRoot: join(f.base, "b") }] };
  });
  const streams = io({ tty: true, answers: "y\n" });
  const code = await main(["projects", "link", "--from-t3"], { ...streams, env: f.env, cwd: f.base, t3 });
  assert.equal(code, 0, streams.stderr.text);
  assert.match(streams.stdout.text, new RegExp(`b  -> ${join(f.base, "b")}`));
  assert.equal((await config()).projects[1].repoPath, join(f.base, "b"));
});

test("projects link --from-t3 with T3 down changes nothing", async () => {
  const { f, config } = await setup();
  const t3 = async () => { throw new Error("T3 Code is not running."); };
  const streams = io({ tty: true, answers: "y\n" });
  const code = await main(["projects", "link", "--from-t3"], { ...streams, env: f.env, cwd: f.base, t3 });
  assert.equal(code, 1);
  assert.match(streams.stderr.text, /T3 not reachable: T3 Code is not running\./);
  assert.equal((await config()).projects[1].repoPath, undefined);
});
