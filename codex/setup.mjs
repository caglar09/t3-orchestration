#!/usr/bin/env node
/**
 * Installs the Codex side of t3-orchestration, so Codex threads in T3 Code get the same
 * reminders and end-of-turn signal as Claude threads.
 *
 *   node codex/setup.mjs install [--codex-home <dir>]... [--skip-token]
 *   node codex/setup.mjs status
 *   node codex/setup.mjs uninstall [--codex-home <dir>]...
 *
 * For every Codex home (each T3 Codex instance's `homePath`, default `~/.codex`) it adds:
 * - `[mcp_servers.t3o]` to `config.toml`, between t3-orchestration markers;
 * - two `mcp_tool` hooks to `hooks.json`: UserPromptSubmit → `prompt_context`, Stop → `turn_stop`.
 * Then it issues the local T3 MCP-client token the hooks use (`~/.t3-orchestration/t3-token`, 0600).
 * Codex asks to trust new hooks once (Settings > Hooks or `/hooks`).
 */
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { readEndpoint, readToken, t3Home, tokenPath, withT3 } from "./t3-client.mjs";

const run = promisify(execFile);
const SERVER_PATH = join(dirname(fileURLToPath(import.meta.url)), "server.mjs");
export const SERVER_NAME = "t3o";
export const BEGIN = "# >>> t3-orchestration (managed by codex/setup.mjs) >>>";
const END = "# <<< t3-orchestration <<<";
const HOOK_TIMEOUT_SEC = 10;

const expandHome = (value) => resolve(value.replace(/^~(?=$|\/)/, homedir()));

/** Codex config homes of T3's enabled Codex instances; `~/.codex` when T3 lists none. */
export async function codexHomes({ settingsPath = join(t3Home(), "userdata", "settings.json"), environment = process.env } = {}) {
  const homes = new Set();
  try {
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    for (const instance of Object.values(settings.providerInstances ?? {})) {
      if (instance?.driver !== "codex" || instance.enabled === false) continue;
      const home = typeof instance.config?.homePath === "string" ? instance.config.homePath.trim() : "";
      homes.add(home ? expandHome(home) : defaultCodexHome(environment));
    }
  } catch {
    // No T3 settings: fall back to the default home.
  }
  if (homes.size === 0) homes.add(defaultCodexHome(environment));
  return [...homes];
}

/** Whether a Codex home has the `t3o` server and its hooks (Codex still has to trust them). */
export async function codexHooked(home) {
  const read = (file) => readFile(join(home, file), "utf8").catch(() => "");
  return (await read("config.toml")).includes(BEGIN) && (await read("hooks.json")).includes(`"server": "${SERVER_NAME}"`);
}

export function defaultCodexHome(environment) {
  return environment.CODEX_HOME?.trim() ? expandHome(environment.CODEX_HOME.trim()) : join(homedir(), ".codex");
}

const tomlString = (value) => JSON.stringify(value);

export function managedTomlBlock(nodePath = process.execPath, serverPath = SERVER_PATH) {
  return [
    BEGIN,
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${tomlString(nodePath)}`,
    `args = [${tomlString(serverPath)}]`,
    "startup_timeout_sec = 10",
    END,
  ].join("\n");
}

function stripManaged(text) {
  const pattern = new RegExp(`\\n?${escape(BEGIN)}[\\s\\S]*?${escape(END)}\\n?`, "g");
  return text.replace(pattern, "\n").replace(/\n{3,}/g, "\n\n");
}

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Returns the new config.toml text; refuses a `t3o` server it does not manage. */
export function withManagedToml(text, block) {
  const unmanaged = stripManaged(text);
  if (new RegExp(`^\\s*\\[mcp_servers\\.${SERVER_NAME}\\]`, "m").test(unmanaged)) {
    throw new Error(`config.toml already defines [mcp_servers.${SERVER_NAME}] outside t3-orchestration's markers.`);
  }
  if (block === null) return unmanaged.trimEnd() + "\n";
  const base = unmanaged.trimEnd();
  return `${base}${base ? "\n\n" : ""}${block}\n`;
}

const isOurs = (handler) => handler?.type === "mcp_tool" && handler.server === SERVER_NAME;

export const MANAGED_HOOKS = {
  UserPromptSubmit: { type: "mcp_tool", server: SERVER_NAME, tool: "prompt_context", input: {}, timeout: HOOK_TIMEOUT_SEC },
  Stop: { type: "mcp_tool", server: SERVER_NAME, tool: "turn_stop", input: { turn_id: "${turn_id}" }, timeout: HOOK_TIMEOUT_SEC },
};

/** Removes our handlers from hooks.json data, then adds them back when `install` is true. */
export function withManagedHooks(data, install) {
  const result = data && typeof data === "object" ? structuredClone(data) : {};
  result.hooks = result.hooks && typeof result.hooks === "object" ? result.hooks : {};
  for (const [event, groups] of Object.entries(result.hooks)) {
    if (!Array.isArray(groups)) continue;
    result.hooks[event] = groups
      .map((group) => ({ ...group, hooks: (group.hooks ?? []).filter((handler) => !isOurs(handler)) }))
      .filter((group) => group.hooks.length > 0);
    if (result.hooks[event].length === 0) delete result.hooks[event];
  }
  if (install) {
    for (const [event, handler] of Object.entries(MANAGED_HOOKS)) {
      result.hooks[event] = [...(result.hooks[event] ?? []), { hooks: [handler] }];
    }
  }
  return result;
}

async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeAtomic(path, text, mode) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.t3o-${process.pid}`;
  await writeFile(temporary, text, mode ? { mode } : undefined);
  await rename(temporary, path);
}

async function backup(path, text) {
  if (text !== null) await writeFile(`${path}.t3o-backup`, text);
}

async function configureHome(home, install) {
  const configPath = join(home, "config.toml");
  const hooksPath = join(home, "hooks.json");
  const configText = await readOptional(configPath);
  const hooksText = await readOptional(hooksPath);
  const nextConfig = withManagedToml(configText ?? "", install ? managedTomlBlock() : null);
  const nextHooks = JSON.stringify(withManagedHooks(hooksText ? JSON.parse(hooksText) : {}, install), null, 2) + "\n";
  if (nextConfig !== (configText ?? "")) {
    await backup(configPath, configText);
    await writeAtomic(configPath, nextConfig);
  }
  if (nextHooks !== hooksText) {
    await backup(hooksPath, hooksText);
    await writeAtomic(hooksPath, nextHooks);
  }
}

export async function issueToken() {
  const base = ["auth", "session", "issue", "--subject", "mcp-client",
    "--scope", "orchestration:read", "--scope", "orchestration:operate",
    "--label", "t3-orchestration hooks", "--token-only"];
  let output;
  try {
    ({ stdout: output } = await run("t3", [...base, "--ttl", "365d"]));
  } catch {
    ({ stdout: output } = await run("t3", base));
  }
  const token = output.trim().split(/\s+/).pop();
  if (!token) throw new Error("t3 printed no token.");
  const path = tokenPath();
  await writeAtomic(path, `${token}\n`, 0o600);
  await chmod(path, 0o600);
  return path;
}

async function checkT3() {
  const endpoint = await readEndpoint();
  const token = await readToken();
  const projects = await withT3({ endpoint, token }, (call) => call("t3_project_list", {}));
  return { endpoint, projectCount: projects?.projects?.length ?? 0 };
}

function parseArgs(argv) {
  const homes = [];
  let skipToken = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--codex-home" && argv[index + 1]) homes.push(expandHome(argv[++index]));
    else if (argv[index] === "--skip-token") skipToken = true;
  }
  return { homes, skipToken };
}

async function main() {
  const [command = "status", ...rest] = process.argv.slice(2);
  const options = parseArgs(rest);
  const homes = options.homes.length > 0 ? options.homes : await codexHomes();

  if (command === "install" || command === "uninstall") {
    const install = command === "install";
    for (const home of homes) {
      await configureHome(home, install);
      console.log(`${install ? "Configured" : "Cleaned"} ${home} (config.toml, hooks.json)`);
    }
    if (install && !options.skipToken) {
      try {
        console.log(`T3 token written to ${await issueToken()}`);
      } catch (error) {
        console.log(`Could not issue the T3 token (${error.message}). Install the t3 CLI (https://t3.codes/install.sh), start T3 Code, then run this again.`);
        process.exitCode = 1;
      }
    }
    if (install) {
      console.log("Next: trust the two t3o hooks in Codex (Settings > Hooks or /hooks), then start new Codex threads in T3.");
    }
    return;
  }

  if (command === "status") {
    for (const home of homes) {
      const config = (await readOptional(join(home, "config.toml"))) ?? "";
      const hooks = (await readOptional(join(home, "hooks.json"))) ?? "";
      console.log(`${home}: server ${config.includes(BEGIN) ? "yes" : "no"}, hooks ${hooks.includes(`"server": "${SERVER_NAME}"`) ? "yes" : "no"}`);
    }
    try {
      const result = await checkT3();
      console.log(`T3 reachable at ${result.endpoint} with the token (${result.projectCount} projects).`);
    } catch (error) {
      console.log(`T3 not reachable with the token: ${error.message}`);
      process.exitCode = 1;
    }
    return;
  }

  console.log("Usage: node codex/setup.mjs install|status|uninstall [--codex-home <dir>]... [--skip-token]");
  process.exitCode = 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
