/** t3o projects [list] | t3o projects link [--project <name>] [--path <dir>] [--from-t3] */
import { access, realpath, stat } from "node:fs/promises";

import { confirm } from "../confirm.mjs";
import { readConfig, writeConfig } from "../context.mjs";
import { UsageError } from "../errors.mjs";
import { projectForFolder } from "../scope.mjs";
import { listT3Projects, projectFolder, projectId } from "../t3.mjs";

const exists = (path) => access(path).then(() => true, () => false);

export async function listProjects(context) {
  const { projects } = await readConfig(context);
  const valid = projects.filter((project) => project?.name);
  const here = await projectForFolder(valid, context.cwd);
  return Promise.all(valid.map(async (project) => ({
    name: project.name,
    repoPath: project.repoPath ?? null,
    linked: Boolean(project.repoPath),
    here: project === here,
    repoExists: project.repoPath ? await exists(project.repoPath) : false,
  })));
}

async function folderOrError(path) {
  try {
    const real = await realpath(path);
    if (!(await stat(real)).isDirectory()) throw new Error();
    return real;
  } catch {
    throw new Error(`No such folder: ${path}`);
  }
}

/** Sets `name`'s repoPath to `path`; refuses a folder another project already has. */
export async function linkProject(context, { name, path }) {
  const config = await readConfig(context);
  const project = config.projects.find((entry) => entry?.name === name);
  if (!project) throw new UsageError(`Unknown project: ${name}`);
  const folder = await folderOrError(path);
  for (const other of config.projects) {
    if (other === project || !other?.repoPath) continue;
    const otherReal = await realpath(other.repoPath).catch(() => other.repoPath);
    if (otherReal === folder) throw new Error(`Already linked to ${other.name}: ${folder}`);
  }
  project.repoPath = folder;
  await writeConfig(context, config);
  return project;
}

async function linkFromT3(context, flags) {
  const t3Projects = await listT3Projects(context);
  const config = await readConfig(context);
  const proposals = [];
  for (const project of config.projects) {
    if (!project?.name || project.repoPath) continue;
    const match = t3Projects.find((entry) => projectId(entry) === project.projectId);
    const folder = match ? projectFolder(match) : null;
    if (folder && (await exists(folder))) proposals.push({ name: project.name, folder: await realpath(folder) });
  }
  if (proposals.length === 0) {
    context.out("No unlinked project has a folder in T3. Use t3o projects link --project <name> --path <dir>.");
    return 0;
  }
  for (const { name, folder } of proposals) context.out(`${name}  -> ${folder}`);
  if (!(await confirm(context, `Link ${proposals.length} project${proposals.length === 1 ? "" : "s"}?`, { yes: flags.yes }))) {
    context.out("Nothing changed.");
    return 0;
  }
  for (const proposal of proposals) await linkProject(context, { name: proposal.name, path: proposal.folder });
  context.out("Linked.");
  return 0;
}

async function link(context, flags) {
  if (flags["from-t3"]) return linkFromT3(context, flags);
  let name = flags.project;
  if (!name) {
    const unlinked = (await readConfig(context)).projects.filter((project) => project?.name && !project.repoPath);
    if (unlinked.length !== 1) throw new UsageError("Name the project: t3o projects link --project <name> [--path <dir>].");
    name = unlinked[0].name;
    const folder = await folderOrError(flags.path ?? context.cwd);
    if (!(await confirm(context, `Link ${name} to ${folder}?`, { yes: flags.yes }))) return 0;
  }
  const project = await linkProject(context, { name, path: flags.path ?? context.cwd });
  context.out(`${project.name}  ${project.repoPath}`);
  return 0;
}

export async function run(_name, args, flags, context) {
  const sub = args[0] ?? "list";
  if (sub === "link") return link(context, flags);
  if (sub !== "list") throw new UsageError(`Unknown projects command: ${sub}. Use list or link.`);
  const rows = await listProjects(context);
  if (flags.json) {
    context.out(JSON.stringify(rows, null, 2));
    return 0;
  }
  if (rows.length === 0) context.out("No registered project. Run t3o init in a project's folder.");
  const width = Math.max(0, ...rows.map((row) => row.name.length));
  for (const row of rows) {
    const where = row.linked ? `${row.repoPath}${row.repoExists ? "" : " (missing)"}` : "not linked";
    context.out(`${row.here ? "*" : " "} ${row.name.padEnd(width)}  ${where}`);
  }
  return 0;
}
