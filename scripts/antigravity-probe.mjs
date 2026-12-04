#!/usr/bin/env node
/**
 * A diagnostic for Antigravity (agy) workers in T3 Code. It sends nothing to T3: it only records,
 * on this machine, whether Antigravity's `SessionStart` and `Stop` hooks fire when T3 drives agy,
 * and what they receive, so that an automatic worker signal can be designed on facts.
 *
 *   node scripts/antigravity-probe.mjs install     # adds the probe to ~/.gemini/config/hooks.json
 *   node scripts/antigravity-probe.mjs status      # shows whether it is installed and the last records
 *   node scripts/antigravity-probe.mjs uninstall   # removes it again
 *
 * Antigravity runs `antigravity-probe.mjs hook <Event>` itself. Each call appends one JSON line to
 * ~/.t3-orchestration/antigravity-probe.jsonl: the time, the event, the hook's stdin, the names of
 * the environment variables, the values of the T3/ACP/agy ones that are not secrets, and the
 * parent process. The hook always prints `{}` and exits 0, so it never changes what agy does.
 */
import { execFileSync } from "node:child_process";
import { appendFile, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HOOK_NAME = "t3o-antigravity-probe";
export const EVENTS = ["SessionStart", "Stop"];
const STDIN_TIMEOUT_MS = 2000;
const SHOWN_VALUE = /^(T3|T3CODE|ACP|AGY|ANTIGRAVITY|GEMINI)_/i;
const SECRET = /TOKEN|SECRET|KEY|PASSWORD|PASS|AUTH|CREDENTIAL|COOKIE/i;

export function hooksPath(environment = process.env) {
  return join(environment.HOME || homedir(), ".gemini", "config", "hooks.json");
}

export function logPath(environment = process.env) {
  const home = environment.T3O_HOME?.trim() || join(environment.HOME || homedir(), ".t3-orchestration");
  return join(home, "antigravity-probe.jsonl");
}

function quote(value) {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** The probe's entry in Antigravity's hooks.json format: hook name → event → handlers. */
export function probeEntry(nodePath, scriptPath) {
  return Object.fromEntries(EVENTS.map((event) => [
    event,
    [{ type: "command", command: `${quote(nodePath)} ${quote(scriptPath)} hook ${event}`, timeout: 5 }],
  ]));
}

/** The hooks config with the probe added or refreshed; the user's other hooks are kept. */
export function withProbe(config, entry) {
  return { ...(config ?? {}), [HOOK_NAME]: entry };
}

/** The hooks config without the probe, or null when it was not there. */
export function withoutProbe(config) {
  if (!config || !(HOOK_NAME in config)) return null;
  const { [HOOK_NAME]: _removed, ...rest } = config;
  return rest;
}

/** Variable names, plus the values that help find the T3 thread and are not secrets. */
export function environmentRecord(environment) {
  const names = Object.keys(environment).sort();
  const values = Object.fromEntries(names
    .filter((name) => SHOWN_VALUE.test(name) && !SECRET.test(name))
    .map((name) => [name, environment[name]]));
  return { names, values, cwd: process.cwd() };
}

export function parseStdin(text) {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { unparsed: text.slice(0, 2000) };
  }
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let text = "";
    const timer = setTimeout(() => resolve(text), STDIN_TIMEOUT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { text += chunk; });
    process.stdin.on("end", () => { clearTimeout(timer); resolve(text); });
    process.stdin.on("error", () => { clearTimeout(timer); resolve(text); });
  });
}

function parentCommand() {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(process.ppid)], { encoding: "utf8", timeout: 1000 }).trim();
  } catch {
    return null;
  }
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`${path} is not valid JSON; fix or move it first.`);
  }
}

async function hook(event) {
  try {
    const record = {
      time: new Date().toISOString(),
      event: event ?? "unknown",
      stdin: parseStdin(await readStdin()),
      env: environmentRecord(process.env),
      parent: { pid: process.ppid, command: parentCommand() },
    };
    const path = logPath();
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {
    // A diagnostic must never disturb the agent.
  }
  process.stdout.write("{}\n");
}

async function install() {
  const path = hooksPath();
  const config = await readJson(path);
  await mkdir(dirname(path), { recursive: true });
  if (config !== null) await copyFile(path, `${path}.bak`);
  const entry = probeEntry(process.execPath, fileURLToPath(import.meta.url));
  await writeFile(path, `${JSON.stringify(withProbe(config, entry), null, 2)}\n`);
  console.log(`Probe added to ${path}${config !== null ? " (backup: hooks.json.bak)" : ""}.`);
  console.log("Restart Antigravity in T3 (or start a new Antigravity thread), let one worker finish a turn,");
  console.log(`then run: node "${fileURLToPath(import.meta.url)}" status`);
}

async function uninstall() {
  const path = hooksPath();
  const next = withoutProbe(await readJson(path));
  if (next === null) return console.log(`No probe in ${path}.`);
  await copyFile(path, `${path}.bak`);
  await writeFile(path, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`Probe removed from ${path} (backup: hooks.json.bak). The log stays at ${logPath()}.`);
}

async function status() {
  const config = await readJson(hooksPath());
  console.log(`Installed in ${hooksPath()}: ${config && HOOK_NAME in config ? "yes" : "no"}`);
  let lines = [];
  try {
    lines = (await readFile(logPath(), "utf8")).trim().split("\n").filter(Boolean);
  } catch {
    // No record yet.
  }
  console.log(`Records in ${logPath()}: ${lines.length}`);
  for (const line of lines.slice(-5)) console.log(line);
}

const COMMANDS = { install, uninstall, status };

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, event] = process.argv.slice(2);
  if (command === "hook") {
    await hook(event);
  } else if (COMMANDS[command]) {
    COMMANDS[command]().catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  } else {
    console.error("Usage: antigravity-probe.mjs install | status | uninstall");
    process.exitCode = 1;
  }
}
