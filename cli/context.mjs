/**
 * Everything a command needs to know about the machine: state paths, the plugin root (the clone
 * this file lives in), the current folder, the terminal, and how to reach T3 and run programs.
 * Tests pass their own values; the CLI passes the process's.
 */
import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readEndpoint, readToken, withT3 } from "../codex/t3-client.mjs";

export const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** Runs a program on this terminal (inherited stdio) and resolves with its exit code. */
export function spawnInherit(command, args = [], options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.on("error", (error) => {
      process.stderr.write(`${command}: ${error.message}\n`);
      resolve(127);
    });
    child.on("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

/** Runs a program and resolves with its exit code and output; never rejects for a non-zero exit. */
export function exec(command, args = [], options = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 127) : 0;
      resolve({ code, stdout: stdout ?? "", stderr: stderr || (error && typeof error.code !== "number" ? error.message : "") || "" });
    });
  });
}

export function createContext({
  env = process.env,
  cwd = process.cwd(),
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  pluginRoot = PLUGIN_ROOT,
  t3,
  run = exec,
  interactive = spawnInherit,
} = {}) {
  const home = env.T3O_HOME?.trim() || join(homedir(), ".t3-orchestration");
  const t3Home = env.T3CODE_HOME?.trim() || join(homedir(), ".t3");
  return {
    env,
    cwd,
    home,
    t3Home,
    pluginRoot,
    stdin,
    stdout,
    stderr,
    isTTY: Boolean(stdin?.isTTY),
    out: (line = "") => stdout.write(`${line}\n`),
    err: (line = "") => stderr.write(`${line}\n`),
    // `work(call)` runs inside one MCP session on T3's local endpoint, with the setup's token.
    t3: t3 ?? (async (work) => withT3({ endpoint: await readEndpoint(env), token: await readToken(env) }, work)),
    run,
    // Programs whose output and input are the user's (python scripts, accounts, probe).
    interactive,
  };
}

export const configPath = (context) => join(context.home, "config.json");

/** The registered projects; a missing file means none. Invalid JSON is an error, never "empty". */
export async function readConfig(context) {
  const path = configPath(context);
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, projects: [] };
    throw error;
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw new Error(`config.json is not valid JSON: ${path}`);
  }
  if (!Array.isArray(config.projects)) config.projects = [];
  return config;
}

/** Writes config.json through a temp file and rename, keeping the previous bytes in config.json.bak. */
export async function writeConfig(context, config) {
  const path = configPath(context);
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(`${path}.bak`, await readFile(path));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = `${path}.t3o-${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`);
  await rename(temporary, path);
}
