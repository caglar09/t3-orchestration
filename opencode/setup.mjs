#!/usr/bin/env node
/**
 * Installs the OpenCode side of t3-orchestration, so OpenCode threads in T3 Code get the same
 * reminders and end-of-turn signal as Claude and Codex threads.
 *
 *   node opencode/setup.mjs install [--config-dir <dir>]
 *   node opencode/setup.mjs status  [--config-dir <dir>]
 *   node opencode/setup.mjs uninstall [--config-dir <dir>]
 *
 * It adds this repository's opencode/plugin.mjs to the `plugins` list of OpenCode's global
 * `opencode.json` (`$OPENCODE_CONFIG_DIR`, else `~/.config/opencode`). OpenCode V2 only. The
 * plugin uses the thread's own T3 connection, so no token is needed; restart T3's OpenCode
 * threads afterwards so their `opencode acp` process loads it.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PLUGIN_PATH = join(dirname(fileURLToPath(import.meta.url)), "plugin.mjs");

export function configDir(environment = process.env, override) {
  if (override) return resolve(override.replace(/^~(?=$|\/)/, homedir()));
  return environment.OPENCODE_CONFIG_DIR?.trim() || join(environment.HOME || homedir(), ".config", "opencode");
}

const isOurs = (entry) => (typeof entry === "string" ? entry : entry?.source ?? entry?.name ?? "") === PLUGIN_PATH;

/** Returns the config with the plugin added (install) or removed, leaving other entries alone. */
export function withPlugin(config, install, pluginPath = PLUGIN_PATH) {
  const next = { ...config };
  const plugins = (Array.isArray(config.plugins) ? config.plugins : []).filter((entry) =>
    (typeof entry === "string" ? entry : entry?.source ?? entry?.name) !== pluginPath);
  if (install) plugins.push(pluginPath);
  if (plugins.length) next.plugins = plugins;
  else delete next.plugins;
  return next;
}

async function readConfig(directory) {
  const path = join(directory, "opencode.json");
  let text = null;
  try {
    text = await readFile(path, "utf8");
  } catch {
    // No config yet.
  }
  // A JSONC file can hold comments that a rewrite would lose: leave it to the user.
  if (text === null && (await readFile(join(directory, "opencode.jsonc"), "utf8").then(() => true, () => false))) {
    throw new Error(`${directory}/opencode.jsonc exists: add "${PLUGIN_PATH}" to its "plugins" list by hand.`);
  }
  return { path, text, config: text ? JSON.parse(text) : { $schema: "https://opencode.ai/config.json" } };
}

async function configure(directory, install) {
  const { path, text, config } = await readConfig(directory);
  const next = withPlugin(config, install);
  const output = `${JSON.stringify(next, null, 2)}\n`;
  if (output === text) return false;
  await mkdir(directory, { recursive: true });
  if (text !== null) await writeFile(`${path}.t3o-backup`, text);
  await writeFile(`${path}.tmp`, output);
  await rename(`${path}.tmp`, path);
  return true;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const index = rest.indexOf("--config-dir");
  return { command, configDirOverride: index >= 0 ? rest[index + 1] : undefined };
}

async function main() {
  const { command, configDirOverride } = parseArgs(process.argv.slice(2));
  const directory = configDir(process.env, configDirOverride);
  if (command === "install" || command === "uninstall") {
    const changed = await configure(directory, command === "install");
    console.log(`${changed ? "Updated" : "Already up to date:"} ${join(directory, "opencode.json")}`);
    if (command === "install") console.log("Restart OpenCode threads in T3 to load the plugin. Diagnostics: ~/.t3-orchestration/opencode.log");
  } else if (command === "status") {
    const { config } = await readConfig(directory);
    const installed = (Array.isArray(config.plugins) ? config.plugins : []).some(isOurs);
    console.log(`${join(directory, "opencode.json")}: plugin ${installed ? "installed" : "not installed"}`);
  } else {
    console.log("Usage: node opencode/setup.mjs install|status|uninstall [--config-dir <dir>]");
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
