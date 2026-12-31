/**
 * What the CLI reads from T3. The folder field of `t3_project_list` is not documented: the
 * candidates below cover the names T3-like servers use. The live check (plan, Task 0) records
 * which one T3 returns; until then, any of them is accepted.
 */
const FOLDER_FIELDS = ["workspaceRoot", "cwd", "path", "folder", "rootPath", "root", "directory", "workspacePath"];

export function projectFolder(project) {
  for (const field of FOLDER_FIELDS) {
    if (typeof project?.[field] === "string" && project[field].startsWith("/")) return project[field];
  }
  return null;
}

export const projectId = (project) => project?.id ?? project?.projectId ?? null;
export const projectTitle = (project) => project?.title ?? project?.name ?? projectId(project);

/** T3's project list, or an Error("T3 not reachable: …"). */
export async function listT3Projects(context) {
  try {
    const data = await context.t3((call) => call("t3_project_list", {}));
    return Array.isArray(data?.projects) ? data.projects : Array.isArray(data) ? data : [];
  } catch (error) {
    throw new Error(`T3 not reachable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The id and link of a thread in a launch result. */
export const threadOf = (result) => ({ threadId: result?.threadId ?? result?.thread?.id ?? result?.id ?? null, link: result?.link ?? result?.url ?? null });
