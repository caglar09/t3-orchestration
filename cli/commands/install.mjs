/**
 * t3o install|uninstall [claude|codex|opencode|all]: wires the plugin into each provider.
 * Claude: `--plugin-dir <root>` in T3's Claude instances (asks first, backs settings.json up).
 * Codex and OpenCode: their own setup scripts, unchanged, with their own output.
 */
import { join } from "node:path";

import { confirm } from "../confirm.mjs";
import { readConfig } from "../context.mjs";
import { UsageError } from "../errors.mjs";
import { instances, readSettings, withPluginDir, writeSettings } from "../claude-settings.mjs";

const PROVIDERS = ["claude", "codex", "opencode"];

/** Providers that have an enabled instance in T3's settings ("all" means these). */
export function presentProviders(settings) {
  const drivers = instances(settings).map(([, instance]) => instance.driver ?? "");
  return PROVIDERS.filter((provider) =>
    provider === "claude" ? drivers.includes("claudeAgent") : provider === "codex" ? drivers.includes("codex") : drivers.some((d) => /opencode/i.test(d)),
  );
}

async function claude(context, add, flags) {
  const settings = await readSettings(context);
  if (!settings) {
    context.out("Claude: T3 settings not found; start T3 Code once, then run this again.");
    return { code: 1, changed: false };
  }
  const { settings: next, changed } = withPluginDir(settings, context.pluginRoot, add);
  if (changed.length === 0) {
    context.out(`Claude: nothing to change (${instances(settings, "claudeAgent").length} instance(s)).`);
    return { code: 0, changed: false };
  }
  const verb = add ? "Add" : "Remove";
  if (!(await confirm(context, `${verb} --plugin-dir ${context.pluginRoot} ${add ? "to" : "from"} ${changed.join(", ")}?`, { yes: flags.yes }))) {
    context.out("Claude: nothing changed.");
    return { code: 0, changed: false };
  }
  await writeSettings(context, next);
  context.out(`Claude: ${add ? "added to" : "removed from"} ${changed.join(", ")} (backup: settings.json.t3o-backup)`);
  return { code: 0, changed: true };
}

async function script(context, provider, command) {
  const code = await context.interactive(process.execPath, [join(context.pluginRoot, provider, "setup.mjs"), command], {
    cwd: context.cwd,
    env: context.env,
  });
  return { code, changed: code === 0 };
}

export async function run(name, args, flags, context) {
  const add = name === "install";
  const wanted = args[0] ?? "all";
  if (wanted !== "all" && !PROVIDERS.includes(wanted)) throw new UsageError(`Usage: t3o ${name} [claude|codex|opencode|all]`);
  const providers = wanted === "all" ? presentProviders(await readSettings(context)) : [wanted];
  if (providers.length === 0) {
    context.out("No Claude, Codex or OpenCode instance in T3's settings. Name one: t3o install claude|codex|opencode.");
    return 1;
  }
  if (!add && providers.includes("claude")) {
    const names = (await readConfig(context)).projects.map((project) => project?.name).filter(Boolean);
    if (names.length) {
      context.err(`Projects still use the plugin: ${names.join(", ")}`);
      return 1;
    }
  }
  let code = 0;
  let changed = false;
  for (const provider of providers) {
    const result = provider === "claude" ? await claude(context, add, flags) : await script(context, provider, name);
    code = Math.max(code, result.code);
    changed ||= result.changed;
  }
  if (changed) context.out("Restart T3 Code so running threads load the change.");
  return code;
}
