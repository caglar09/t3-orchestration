#!/usr/bin/env node
/**
 * Installs the OpenCode side of t3-orchestration, so OpenCode threads in T3 Code get the same
 * reminders and end-of-turn signal as Claude and Codex threads. OpenCode V2 only.
 *
 *   node opencode/setup.mjs install [--config-dir <dir>] [--skip-token]
 *   node opencode/setup.mjs status  [--config-dir <dir>]
 *   node opencode/setup.mjs uninstall [--config-dir <dir>]
 *
 * It writes a one-line loader, `plugins/t3-orchestration.js`, in OpenCode's global config
 * directory (`$OPENCODE_CONFIG_DIR`, else `~/.config/opencode`), which OpenCode discovers by
 * itself: no edit of `opencode.json(c)`. (A file path in the config's `plugins` list is refused
 * by OpenCode V2, which wants a directory there.) Then it issues the local T3 MCP-client token
 * (`~/.t3-orchestration/t3-token`, shared with the Codex setup) that the plugin uses under T3's
 * shared OpenCode server. Restart T3 afterwards, so its OpenCode server loads the plugin.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { issueToken } from "../codex/setup.mjs";
import { readToken } from "../codex/t3-client.mjs";

export const PLUGIN_PATH = join(dirname(fileURLToPath(import.meta.url)), "plugin.mjs");
const LOADER_NAME = "t3-orchestration.js";

export function configDir(environment = process.env, override) {
  if (override) return resolve(override.replace(/^~(?=$|\/)/, homedir()));
  return environment.OPENCODE_CONFIG_DIR?.trim() || join(environment.HOME || homedir(), ".config", "opencode");
}

export const loaderPath = (directory) => join(directory, "plugins", LOADER_NAME);

export function loaderSource(pluginPath = PLUGIN_PATH) {
  return `// Managed by t3-orchestration (opencode/setup.mjs). Loads its OpenCode plugin.\nexport { default } from ${JSON.stringify(pathToFileURL(pluginPath).href)};\n`;
}

async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const index = rest.indexOf("--config-dir");
  return { command, configDirOverride: index >= 0 ? rest[index + 1] : undefined, skipToken: rest.includes("--skip-token") };
}

async function main() {
  const { command, configDirOverride, skipToken } = parseArgs(process.argv.slice(2));
  const directory = configDir(process.env, configDirOverride);
  const path = loaderPath(directory);
  if (command === "install") {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, loaderSource());
    console.log(`Wrote ${path}`);
    if (!skipToken) {
      const hasToken = await readToken().then(() => true, () => false);
      console.log(hasToken ? "T3 token already present." : `Issued T3 token: ${await issueToken()}`);
    }
    console.log("Restart T3 Code (its OpenCode server) to load the plugin. Diagnostics: ~/.t3-orchestration/opencode.log");
  } else if (command === "uninstall") {
    await rm(path, { force: true });
    console.log(`Removed ${path}`);
  } else if (command === "status") {
    const text = await readOptional(path);
    console.log(`${path}: ${text === null ? "not installed" : text === loaderSource() ? "installed" : "present, points elsewhere"}`);
    const hasToken = await readToken().then(() => true, () => false);
    console.log(`T3 token: ${hasToken ? "present" : "missing (run install)"}`);
  } else {
    console.log("Usage: node opencode/setup.mjs install|status|uninstall [--config-dir <dir>] [--skip-token]");
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
