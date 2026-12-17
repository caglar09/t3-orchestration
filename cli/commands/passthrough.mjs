/**
 * Commands that hand the terminal to an existing script: accounts, probe (Node), memory and rules
 * (Python). memory and rules need one project: --project, or the project of this folder.
 */
import { join } from "node:path";

import { UsageError } from "../errors.mjs";
import { runPython } from "../python.mjs";
import { resolveProjects } from "../scope.mjs";

function node(context, script, args) {
  return context.interactive(process.execPath, [join(context.pluginRoot, "scripts", script), ...args], {
    cwd: context.cwd,
    env: context.env,
  });
}

async function oneProject(context, flags) {
  const { projects } = await resolveProjects(context, { project: flags.project }, { outside: "error" });
  return projects[0];
}

export async function run(name, args, flags, context) {
  if (name === "accounts") return node(context, "accounts.mjs", args);
  if (name === "probe") {
    if (args[0] !== "antigravity") throw new UsageError("Usage: t3o probe antigravity install|status|uninstall");
    return node(context, "antigravity-probe.mjs", args.slice(1));
  }
  const project = await oneProject(context, flags);
  if (name === "memory") {
    if (!project.libraryPath) {
      context.err(`Project ${project.name} has no memory library.`);
      return 1;
    }
    return runPython(context, "memory.py", ["--library", project.libraryPath, ...args]);
  }
  return runPython(context, "rules.py", ["--project", project.name, ...args]);
}
