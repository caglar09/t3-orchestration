#!/usr/bin/env node
/**
 * Adds the "Project memory" item of the current coordinator template to coordinator reminders
 * written before it existed, for every configured project that has a library. Each changed file is backed up as
 * `<file>.bak`; files that already have the item, and projects without memory, are left alone.
 *
 *   node scripts/upgrade-reminders.mjs
 */
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MARKER = "- Project memory:";
// The item goes right before this line of each reminder, as in the templates.
// Only the coordinator reads the library; workers get the notes that apply in their brief.
const ANCHORS = { "coordinator.md": "- An ended turn" };

/** The template's memory item, filled in. */
export function memoryItem(template, values) {
  const lines = template.split("\n");
  const start = lines.findIndex((line) => line.startsWith(MARKER));
  if (start < 0) throw new Error("Template has no Project memory item.");
  let end = start + 1;
  while (end < lines.length && lines[end].startsWith("  ")) end += 1;
  return lines.slice(start, end).join("\n")
    .replaceAll("{{LIBRARY_PATH}}", values.libraryPath)
    .replaceAll("{{PLUGIN_ROOT}}", values.pluginRoot);
}

/** Returns the reminder with the item inserted, or null when nothing should change. */
export function withMemoryItem(reminder, item, anchor) {
  if (reminder.includes(MARKER)) return null;
  const lines = reminder.split("\n");
  const at = lines.findIndex((line) => line.startsWith(anchor));
  const index = at >= 0 ? at : lines.findIndex((line) => line.startsWith("Project rules:"));
  if (index < 0) return `${reminder.trimEnd()}\n${item}\n`;
  lines.splice(at >= 0 ? index : index - 1, 0, item);
  return lines.join("\n");
}

async function main() {
  const home = process.env.T3O_HOME?.trim() || join(homedir(), ".t3-orchestration");
  const config = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
  for (const project of config.projects ?? []) {
    if (!project?.libraryPath) {
      console.log(`${project?.name}: no memory, skipped`);
      continue;
    }
    for (const [file, anchor] of Object.entries(ANCHORS)) {
      const path = join(home, "projects", project.name, file);
      let reminder;
      try {
        reminder = await readFile(path, "utf8");
      } catch {
        console.log(`${project.name}/${file}: missing, skipped`);
        continue;
      }
      const template = await readFile(join(PLUGIN_ROOT, "templates", file), "utf8");
      const next = withMemoryItem(reminder, memoryItem(template, { libraryPath: project.libraryPath, pluginRoot: PLUGIN_ROOT }), anchor);
      if (next === null) {
        console.log(`${project.name}/${file}: already has it`);
        continue;
      }
      await copyFile(path, `${path}.bak`);
      await writeFile(path, next);
      console.log(`${project.name}/${file}: memory item added (backup: ${file}.bak)`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
