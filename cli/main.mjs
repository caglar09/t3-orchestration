/**
 * t3o: one command for t3-orchestration's maintenance, from any folder.
 * Project commands act on the project of the current folder, or on every registered project
 * after showing the changes and asking (see cli/scope.mjs).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { closeInput } from "./confirm.mjs";
import { createContext, PLUGIN_ROOT } from "./context.mjs";
import { UsageError } from "./errors.mjs";

// Each command's module exports `run(args, flags, context) => Promise<number>`.
// `raw` commands get their arguments untouched (they are passed on to another program).
export const COMMANDS = {
  doctor: { summary: "check the machine, T3 and every registered project (read-only)", module: "doctor" },
  install: { summary: "load the plugin for claude, codex, opencode or all", module: "install" },
  uninstall: { summary: "unload the plugin for claude, codex, opencode or all", module: "install" },
  "self-update": { summary: "pull the clone, reinstall what changed, offer the reminder upgrade", module: "self-update" },
  accounts: { summary: "account usage and the instance to launch on [claude|codex]", module: "passthrough", raw: true },
  probe: { summary: "Antigravity hook diagnostic: probe antigravity install|status|uninstall", module: "passthrough", raw: true },
  projects: { summary: "list registered projects; projects link sets a project's folder", module: "projects" },
  init: { summary: "register this folder as a new project and create its coordinator", module: "init" },
  upgrade: { summary: "bring reminders up to the templates (this project, or all after asking)", module: "upgrade" },
  memory: { summary: "run scripts/memory.py for this project's library", module: "passthrough", raw: true },
  rules: { summary: "run scripts/rules.py for this project", module: "passthrough", raw: true },
};

const OPTIONS = {
  project: { type: "string" },
  all: { type: "boolean" },
  "dry-run": { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  json: { type: "boolean" },
  cwd: { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  path: { type: "string" },
  "from-t3": { type: "boolean" },
  online: { type: "boolean" },
  name: { type: "string" },
  "rules-file": { type: "string" },
  memory: { type: "boolean" },
  "no-memory": { type: "boolean" },
  "memory-every": { type: "string" },
  coordinator: { type: "string" },
  "coordinator-model": { type: "string" },
  "memory-provider": { type: "string" },
  "memory-model": { type: "string" },
  "memory-access": { type: "string" },
  "t3-project": { type: "string" },
};

export function usage() {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
  return [
    "Usage: t3o <command> [options]",
    "",
    "Commands:",
    ...Object.entries(COMMANDS).map(([name, { summary }]) => `  ${name.padEnd(width)}  ${summary}`),
    "",
    "Options: --project <name>, --all, --dry-run, --yes, --json, --cwd <dir>, --help, --version",
    "Inside a registered project's folder, project commands act on that project only.",
  ].join("\n");
}

async function version(context) {
  const pkg = JSON.parse(await readFile(join(context.pluginRoot, "package.json"), "utf8"));
  const head = await context.run("git", ["-C", context.pluginRoot, "rev-parse", "--short", "HEAD"]);
  const commit = head.code === 0 && head.stdout.trim() ? head.stdout.trim() : "unknown";
  return `t3o ${pkg.version} (${commit}) ${context.pluginRoot}`;
}

/** Splits leading `--project x` / `--cwd x` off a raw command's arguments. */
export function leadingScope(args) {
  const flags = {};
  let index = 0;
  while (index < args.length && (args[index] === "--project" || args[index] === "--cwd") && args[index + 1] !== undefined) {
    flags[args[index].slice(2)] = args[index + 1];
    index += 2;
  }
  return { flags, rest: args.slice(index) };
}

export async function main(argv, contextOptions = {}) {
  const context = createContext(contextOptions);
  try {
    const at = argv.findIndex((arg) => !arg.startsWith("-"));
    const name = at >= 0 ? argv[at] : undefined;
    const command = name ? COMMANDS[name] : undefined;
    if (name && !command) throw new UsageError(`Unknown command: ${name}\n\n${usage()}`);

    if (command?.raw) {
      const before = parseArgs({ args: argv.slice(0, at), options: OPTIONS, strict: true }).values;
      const { flags, rest } = leadingScope(argv.slice(at + 1));
      const all = { ...before, ...flags };
      if (all.cwd) context.cwd = all.cwd;
      const module = await import(`./commands/${command.module}.mjs`);
      return await module.run(name, rest, all, context);
    }

    const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: true });
    if (values.cwd) context.cwd = values.cwd;
    if (values.version) {
      context.out(await version(context));
      return 0;
    }
    if (!command || values.help) {
      context.out(usage());
      return 0;
    }
    const module = await import(`./commands/${command.module}.mjs`);
    return await module.run(name, positionals.slice(1), values, context);
  } catch (error) {
    if (error?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || error?.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      context.err(error.message);
      return 2;
    }
    context.err(error instanceof Error ? error.message : String(error));
    return typeof error?.exitCode === "number" ? error.exitCode : 1;
  } finally {
    closeInput(context);
  }
}

export { PLUGIN_ROOT };
