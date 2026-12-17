#!/usr/bin/env node
/**
 * Brings the reminder files of every configured project up to the current templates, without
 * touching what the user wrote:
 * - adds the coordinator items that older reminders lack (the "Project memory" item, only for
 *   projects with a library, the item on workers of other providers, and the item that ends the
 *   turn after a launch instead of waiting, and the "Project rules and decisions" item, only for
 *   projects with a `repoPath`);
 * - writes `worker-manual.md`, the reminder the coordinator pastes into workers on providers the
 *   plugin cannot reach (Antigravity, OpenCode), filled in with the rules of the existing
 *   `worker.md`.
 * Each changed reminder is backed up as `<file>.bak`; an existing `worker-manual.md` is never
 * replaced.
 *
 *   node scripts/upgrade-reminders.mjs
 */
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MEMORY_MARKER = "- Project memory:";
const OTHER_PROVIDER_MARKER = "- A worker on a provider other than";
const NO_WAIT_MARKER = "- After launching or messaging a worker, end your turn";
const PROJECT_RULES_MARKER = "- Project rules and decisions:";
const RULES_HEADING = "Project rules:";
// Each item goes right before its anchor line, as in the templates.
// Only the coordinator reads the library; workers get the notes that apply in their brief.
const ITEMS = [
  { file: "coordinator.md", marker: MEMORY_MARKER, anchor: "- An ended turn", needsLibrary: true },
  { file: "coordinator.md", marker: OTHER_PROVIDER_MARKER, anchor: "- A message ending with [T3O_SIGNAL_V1]" },
  { file: "coordinator.md", marker: NO_WAIT_MARKER, anchor: "- A message ending with [T3O_SIGNAL_V1]" },
  // Rule capture writes into the target repository, so it needs the project's repoPath.
  { file: "coordinator.md", marker: PROJECT_RULES_MARKER, anchor: "- An ended turn", needsRepo: true },
];

function fill(text, values) {
  return text
    .replaceAll("{{LIBRARY_PATH}}", values.libraryPath ?? "")
    .replaceAll("{{PLUGIN_ROOT}}", values.pluginRoot)
    .replaceAll("{{PROJECT_NAME}}", values.projectName ?? "")
    .replaceAll("{{COORDINATOR_THREAD_ID}}", values.coordinatorThreadId ?? "");
}

/** The template's item that starts with `marker`, with its indented lines, filled in. */
export function templateItem(template, marker, values) {
  const lines = template.split("\n");
  const start = lines.findIndex((line) => line.startsWith(marker));
  if (start < 0) throw new Error(`Template has no item starting with "${marker}".`);
  let end = start + 1;
  while (end < lines.length && lines[end].startsWith("  ")) end += 1;
  return fill(lines.slice(start, end).join("\n"), values);
}

/** The template's memory item, filled in. */
export function memoryItem(template, values) {
  try {
    return templateItem(template, MEMORY_MARKER, values);
  } catch {
    throw new Error("Template has no Project memory item.");
  }
}

/** Returns the reminder with the item inserted, or null when it already has it. */
export function withItem(reminder, item, anchor, marker) {
  if (reminder.includes(marker)) return null;
  const lines = reminder.split("\n");
  const at = lines.findIndex((line) => line.startsWith(anchor));
  const index = at >= 0 ? at : lines.findIndex((line) => line.startsWith(RULES_HEADING));
  if (index < 0) return `${reminder.trimEnd()}\n${item}\n`;
  lines.splice(at >= 0 ? index : index - 1, 0, item);
  return lines.join("\n");
}

export function withMemoryItem(reminder, item, anchor) {
  return withItem(reminder, item, anchor, MEMORY_MARKER);
}

/** The project rules the user wrote at the end of a reminder, or null when it has none. */
export function projectRules(reminder) {
  const lines = reminder.split("\n");
  const at = lines.findIndex((line) => line.startsWith(RULES_HEADING));
  if (at < 0) return null;
  return lines.slice(at + 1).join("\n").trimEnd();
}

/** `worker-manual.md` for a project, from the template and the rules of its `worker.md`. */
export function workerManual(template, values, workerReminder) {
  const rules = projectRules(workerReminder) ?? "- (none)";
  return `${fill(template, values).replaceAll("{{PROJECT_RULES}}", rules).trimEnd()}\n`;
}

async function readOrNull(path) {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * The changes `project` needs, computed without writing anything. Items for the same file are
 * planned on the text the previous item produced, so applying them in order gives one final text.
 * A change: { project, file, path, kind: "item-added" | "file-written" | "skipped", label,
 * marker?, reason?, next? } where `next` is the file's whole new text.
 */
export async function planUpgrade(project, { home, pluginRoot = PLUGIN_ROOT }) {
  const directory = join(home, "projects", project.name);
  const values = {
    libraryPath: project.libraryPath,
    pluginRoot,
    projectName: project.name,
    coordinatorThreadId: project.coordinatorThreadId,
  };
  const changes = [];
  const working = new Map();
  const skip = (file, label, reason, marker) => changes.push({ project: project.name, file, path: join(directory, file), kind: "skipped", label, marker, reason });

  for (const { file, marker, anchor, needsLibrary, needsRepo } of ITEMS) {
    const label = `${project.name}/${file} (${marker.slice(2)}…)`;
    if (needsLibrary && !project.libraryPath) { skip(file, label, "no memory, skipped", marker); continue; }
    if (needsRepo && !project.repoPath) { skip(file, label, "no repoPath, skipped", marker); continue; }
    const path = join(directory, file);
    const reminder = working.has(path) ? working.get(path) : await readOrNull(path);
    if (reminder === null) { skip(file, label, "missing, skipped", marker); continue; }
    const template = await readFile(join(pluginRoot, "templates", file), "utf8");
    const next = withItem(reminder, templateItem(template, marker, values), anchor, marker);
    if (next === null) { skip(file, label, "already has it", marker); continue; }
    working.set(path, next);
    changes.push({ project: project.name, file, path, kind: "item-added", label, marker, next });
  }

  const manualLabel = `${project.name}/worker-manual.md`;
  const worker = await readOrNull(join(directory, "worker.md"));
  if (worker === null) {
    skip("worker-manual.md", manualLabel, "no worker.md to take the rules from, skipped");
    return changes;
  }
  const template = await readFile(join(pluginRoot, "templates", "worker-manual.md"), "utf8");
  const next = workerManual(template, values, worker);
  const path = join(directory, "worker-manual.md");
  const current = await readOrNull(path);
  // The file is the user's once written: an edited or older one is reported, never replaced.
  if (current !== null) {
    skip("worker-manual.md", manualLabel, current === next ? "up to date" : "differs from the template, left alone");
    return changes;
  }
  changes.push({ project: project.name, file: "worker-manual.md", path, kind: "file-written", label: manualLabel, next });
  return changes;
}

/** Writes planned changes: each changed reminder once, its previous text kept as `<file>.bak`. */
export async function applyUpgrade(changes) {
  const finals = new Map();
  for (const change of changes) {
    if (change.kind === "skipped") continue;
    finals.set(change.path, change);
  }
  for (const [path, change] of finals) {
    if (change.kind === "item-added") await copyFile(path, `${path}.bak`);
    await writeFile(path, change.next);
  }
}

/** One output line for a change, worded as done, or as to be done in a dry run. */
export function formatChange(change, { dryRun = false } = {}) {
  if (change.kind === "item-added") return `${change.label}: ${dryRun ? "item to add" : `item added (backup: ${change.file}.bak)`}`;
  if (change.kind === "file-written") return `${change.label}: ${dryRun ? "to write" : "written"}`;
  return `${change.label}: ${change.reason}`;
}

async function main() {
  const home = process.env.T3O_HOME?.trim() || join(homedir(), ".t3-orchestration");
  const config = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
  for (const project of config.projects ?? []) {
    if (!project?.name) continue;
    const changes = await planUpgrade(project, { home, pluginRoot: PLUGIN_ROOT });
    await applyUpgrade(changes);
    for (const change of changes) console.log(formatChange(change));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
