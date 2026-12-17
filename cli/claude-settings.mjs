/**
 * T3's provider settings (`<T3 home>/userdata/settings.json`) and the `--plugin-dir <root>` flag
 * in the launch arguments of its Claude instances. T3 may store `launchArgs` as one string or as
 * a list; both are kept in the form they came in (plan, Task 0 checks which one T3 writes).
 */
import { copyFile, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const settingsPath = (context) => join(context.t3Home, "userdata", "settings.json");

export async function readSettings(context) {
  try {
    return JSON.parse(await readFile(settingsPath(context), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`T3 settings are not valid JSON: ${settingsPath(context)}`);
  }
}

/** Enabled instances as [id, instance], optionally of one driver. */
export function instances(settings, driver) {
  return Object.entries(settings?.providerInstances ?? {}).filter(
    ([, instance]) => instance && instance.enabled !== false && (!driver || instance.driver === driver),
  );
}

function tokens(launchArgs) {
  if (Array.isArray(launchArgs)) return launchArgs.map(String);
  if (typeof launchArgs === "string") return launchArgs.match(/"[^"]*"|'[^']*'|\S+/g)?.map((t) => t.replace(/^(["'])(.*)\1$/, "$2")) ?? [];
  return [];
}

const quote = (value) => (/[\s"']/.test(value) ? JSON.stringify(value) : value);

/** True when the args already carry `--plugin-dir <root>` (or `--plugin-dir=<root>`). */
export function hasPluginDir(launchArgs, pluginRoot) {
  const list = tokens(launchArgs);
  return list.some((token, index) => token === `--plugin-dir=${pluginRoot}` || (token === "--plugin-dir" && list[index + 1] === pluginRoot));
}

function withoutPluginDir(list, pluginRoot) {
  const kept = [];
  for (let index = 0; index < list.length; index += 1) {
    if (list[index] === `--plugin-dir=${pluginRoot}`) continue;
    if (list[index] === "--plugin-dir" && list[index + 1] === pluginRoot) {
      index += 1;
      continue;
    }
    kept.push(list[index]);
  }
  return kept;
}

/**
 * Adds (or removes) `--plugin-dir <root>` on every enabled Claude instance; other drivers and
 * other arguments stay as they are. Returns a new settings object and the ids it changed.
 */
export function withPluginDir(settings, pluginRoot, add) {
  const next = structuredClone(settings ?? {});
  const changed = [];
  for (const [id, instance] of instances(next, "claudeAgent")) {
    const config = (instance.config ??= {});
    const present = hasPluginDir(config.launchArgs, pluginRoot);
    if (present === add) continue;
    const list = add ? [...tokens(config.launchArgs), "--plugin-dir", pluginRoot] : withoutPluginDir(tokens(config.launchArgs), pluginRoot);
    config.launchArgs = Array.isArray(config.launchArgs) ? list : list.map(quote).join(" ");
    changed.push(id);
  }
  return { settings: next, changed };
}

/** Writes settings.json through a temp file, keeping the previous file as settings.json.t3o-backup. */
export async function writeSettings(context, settings) {
  const path = settingsPath(context);
  await copyFile(path, `${path}.t3o-backup`).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  const temporary = `${path}.t3o-${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`);
  await rename(temporary, path);
}
