import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
export const BIN = join(ROOT, "bin", "t3o.mjs");

export async function tempDir(prefix = "t3o-") {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

/** A temp T3O_HOME with config.json holding `projects`, and a temp T3 home. */
export async function fixture(projects = []) {
  const base = await tempDir();
  const home = join(base, "t3o-home");
  const t3Home = join(base, "t3-home");
  await mkdir(home, { recursive: true });
  await mkdir(join(t3Home, "userdata"), { recursive: true });
  await writeFile(join(home, "config.json"), JSON.stringify({ version: 1, projects }, null, 2) + "\n");
  return { base, home, t3Home, env: { ...process.env, T3O_HOME: home, T3CODE_HOME: t3Home, HOME: base } };
}

export function runBin(args, { env = process.env, cwd = process.cwd(), input } = {}) {
  const result = spawnSync(process.execPath, [BIN, ...args], { env, cwd, input, encoding: "utf8" });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** In-process io for main(): collects output, optional TTY stdin fed with `answers`. */
export function io({ env, cwd, answers, tty = false } = {}) {
  const stdout = { text: "", write(chunk) { this.text += chunk; return true; } };
  const stderr = { text: "", write(chunk) { this.text += chunk; return true; } };
  const stdin = new PassThrough();
  stdin.isTTY = tty;
  if (answers !== undefined) stdin.end(answers);
  return { env, cwd, stdin, stdout, stderr };
}
