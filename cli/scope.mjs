/**
 * Which registered projects a command acts on, in this order: --project, --all, the project
 * whose repoPath contains the current folder (deepest wins), else what `outside` says.
 */
import { realpath } from "node:fs/promises";
import { sep } from "node:path";

import { readConfig } from "./context.mjs";
import { UsageError } from "./errors.mjs";

async function real(path) {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

/** The project whose repoPath contains `folder`, the deepest one; null when none does. */
export async function projectForFolder(projects, folder) {
  const here = await real(folder);
  if (!here) return null;
  let best = null;
  let bestLength = -1;
  for (const project of projects) {
    if (typeof project?.repoPath !== "string" || !project.repoPath) continue;
    const root = await real(project.repoPath);
    if (!root) continue;
    const inside = here === root || here.startsWith(root.endsWith(sep) ? root : root + sep);
    if (inside && root.length > bestLength) {
      best = project;
      bestLength = root.length;
    }
  }
  return best;
}

export async function resolveProjects(context, flags = {}, { outside }) {
  const { projects } = await readConfig(context);
  const valid = projects.filter((project) => project?.name);
  if (flags.project) {
    const project = valid.find((entry) => entry.name === flags.project);
    if (!project) throw new UsageError(`Unknown project: ${flags.project}`);
    return { projects: [project], reason: "named" };
  }
  if (flags.all) return { projects: valid, reason: "all" };
  const here = await projectForFolder(valid, context.cwd);
  if (here) return { projects: [here], reason: "folder" };
  if (outside === "all") return { projects: valid, reason: "outside" };
  if (outside === "new") return { projects: [], reason: "new" };
  throw new UsageError("Not inside a registered project. Use --project <name> or --all.");
}
