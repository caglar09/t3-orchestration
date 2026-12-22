/**
 * Fills the reminder templates for a new project, as the setup skill's step 4 describes: the
 * `- Project memory:` item goes without a library, `- Project rules and decisions:` without a
 * repoPath, and the rules become a bullet list.
 */
import { cp, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MEMORY_MARKER = "- Project memory:";
const RULES_MARKER = "- Project rules and decisions:";

/** The text without the item starting with `marker` and its indented lines. */
export function withoutItem(text, marker) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(marker));
  if (start < 0) return text;
  let end = start + 1;
  while (end < lines.length && lines[end].startsWith("  ")) end += 1;
  lines.splice(start, end - start);
  return lines.join("\n");
}

export function rulesList(rules) {
  const items = rules.map((rule) => rule.trim()).filter(Boolean);
  return items.length ? items.map((rule) => (rule.startsWith("- ") ? rule : `- ${rule}`)).join("\n") : "- (none)";
}

function fill(text, values) {
  return text
    .replaceAll("{{PROJECT_NAME}}", values.projectName)
    .replaceAll("{{COORDINATOR_THREAD_ID}}", values.coordinatorThreadId)
    .replaceAll("{{PLUGIN_ROOT}}", values.pluginRoot)
    .replaceAll("{{LIBRARY_PATH}}", values.libraryPath ?? "")
    .replaceAll("{{PROJECT_RULES}}", rulesList(values.rules ?? []));
}

/** `{ "coordinator.md", "worker.md", "worker-manual.md" }` filled for one project. */
export async function renderReminders(values) {
  const result = {};
  for (const file of ["coordinator.md", "worker.md", "worker-manual.md"]) {
    let text = await readFile(join(values.pluginRoot, "templates", file), "utf8");
    if (!values.libraryPath) text = withoutItem(text, MEMORY_MARKER);
    if (!values.repoPath) text = withoutItem(text, RULES_MARKER);
    result[file] = `${fill(text, values).trimEnd()}\n`;
  }
  return result;
}

/** Copies templates/library/ to `libraryPath`, filling {{PROJECT_NAME}} in its Markdown files. */
export async function copyLibrary(pluginRoot, libraryPath, projectName) {
  await cp(join(pluginRoot, "templates", "library"), libraryPath, { recursive: true, errorOnExist: true, force: false });
  for (const entry of await readdir(libraryPath, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const path = join(entry.parentPath ?? entry.path, entry.name);
    const text = await readFile(path, "utf8");
    if (text.includes("{{PROJECT_NAME}}")) await writeFile(path, text.replaceAll("{{PROJECT_NAME}}", projectName));
  }
}

/** The memory thread's first message (setup skill, step 5). */
export function memoryMessage({ projectName, pluginRoot, everyMs }) {
  return [
    `You are the memory thread of \`${projectName}\`. Create your own schedule with \`schedule_task\`:`,
    `\`schedule: {type: "interval", everyMs: ${everyMs}}\`, \`bindToCurrentThread: true\`, title`,
    `\`${projectName} memory pass\`, prompt \`Read ${pluginRoot}/skills/memory/SKILL.md and run one incremental pass.\``,
    "Report the schedule id and next run time, then stop. Do not run a pass yet.",
    "T3's tools may carry a server prefix in your tool list (such as `t3-code-…_schedule_task`); use them under that name.",
    "If you have no `schedule_task` at all, say exactly \"No schedule_task in this thread\" and stop: passes then run only when the user asks here.",
  ].join("\n");
}
