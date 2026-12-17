/** Runs one of the plugin's Python scripts on the user's terminal, isolated (-I). */
import { join } from "node:path";

export function pythonCommand(env) {
  return env.T3O_PYTHON?.trim() || "python3";
}

export function runPython(context, script, args) {
  return context.interactive(pythonCommand(context.env), ["-I", join(context.pluginRoot, "scripts", script), ...args], {
    cwd: context.cwd,
    env: context.env,
  });
}
