/**
 * t3o init: registers the current folder as a new project. It finds the folder's T3 project,
 * asks the setup questions (or reads them from flags), creates the coordinator thread in T3,
 * writes the reminders (and the library), launches the memory thread, and writes config.json
 * last. When T3 cannot create the coordinator, nothing is written and the setup skill's prompt
 * is printed to paste into a thread instead.
 */
import { access, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { instances, readSettings } from "../claude-settings.mjs";
import { ask, confirm } from "../confirm.mjs";
import { readConfig, writeConfig } from "../context.mjs";
import { UsageError } from "../errors.mjs";
import { modelFinder } from "../models.mjs";
import { projectForFolder } from "../scope.mjs";
import { listT3Projects, projectFolder, projectId, projectTitle } from "../t3.mjs";
import { copyLibrary, memoryMessage, renderReminders } from "../templates.mjs";

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const exists = (path) => access(path).then(() => true, () => false);

export const defaultName = (folder) =>
  basename(folder).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "project";

const fallback = (context) =>
  `In a new thread of this project in T3 Code, paste:\n  Read ${join(context.pluginRoot, "skills", "setup", "SKILL.md")} and follow it`;

async function gitRoot(context) {
  const result = await context.run("git", ["-C", context.cwd, "rev-parse", "--show-toplevel"]);
  return result.code === 0 ? realpath(result.stdout.trim()) : null;
}

/**
 * The T3 project for `folder` (the deepest one whose folder contains it, else --t3-project, else a
 * pick), with T3's whole project list.
 */
async function findT3Project(context, folder, flags) {
  const list = await listT3Projects(context);
  return { project: await pickT3Project(context, folder, flags, list), list };
}

async function pickT3Project(context, folder, flags, list) {
  if (flags["t3-project"]) {
    const named = list.find((project) => projectId(project) === flags["t3-project"]);
    if (!named) throw new UsageError(`T3 has no project ${flags["t3-project"]}.`);
    return named;
  }
  let best = null;
  let bestLength = -1;
  for (const project of list) {
    const root = projectFolder(project);
    const real = root ? await realpath(root).catch(() => null) : null;
    if (real && (folder === real || folder.startsWith(`${real}/`)) && real.length > bestLength) {
      best = project;
      bestLength = real.length;
    }
  }
  if (best) return best;
  if (list.length === 0) throw new Error("T3 has no project. Add this folder as a project in T3 Code first.");
  const lines = list.map((project, index) => `  ${index + 1}. ${projectTitle(project)} (${projectId(project)})`);
  if (!context.isTTY) throw new UsageError(`No T3 project has this folder. Pass --t3-project <id>:\n${lines.join("\n")}`);
  context.out("No T3 project has this folder. Which one is it?");
  for (const line of lines) context.out(line);
  const pick = Number(await ask(context, "Number: "));
  if (!Number.isInteger(pick) || pick < 1 || pick > list.length) throw new UsageError("No project picked.");
  return list[pick - 1];
}

function pickInstance(choices, wanted, what) {
  if (wanted) {
    const found = choices.find(([id]) => id === wanted);
    if (!found) throw new UsageError(`No enabled Claude or Codex instance ${wanted} in T3's settings (${what}).`);
    return found;
  }
  return choices[0];
}

/**
 * The model for `instance`: the flag, else a typed answer (default: the model T3 last used on that
 * instance), else that default. With --yes the default is taken without asking; a terminal is
 * still asked when there is none. T3 refuses a launch without a model, so none is a usage error.
 */
async function pickModel(context, { flag, flagName, what, instance, fallbackModel, interactive, find }) {
  if (flag) return flag;
  const [id, { driver }] = instance;
  const found = fallbackModel ?? (await find(id, driver));
  let model = found;
  if (interactive || (context.isTTY && !found)) {
    const prompt = found ? `${what} model for ${id} [${found}] ` : `${what} model for ${id} (the name in T3's model picker): `;
    model = (await ask(context, prompt)) || found;
  }
  if (!model) throw new UsageError(`T3 needs a model for ${id}. Pass ${flagName} <model> (the name in T3's model picker for that instance).`);
  return model;
}

async function answers(context, flags, folder, find) {
  const settings = await readSettings(context);
  const choices = instances(settings).filter(([, instance]) => instance.driver === "claudeAgent" || instance.driver === "codex");
  if (choices.length === 0) throw new Error("T3's settings have no enabled Claude or Codex instance to run the coordinator.");
  const interactive = context.isTTY && !flags.yes;
  const question = async (prompt, fallbackValue) => (interactive ? (await ask(context, `${prompt} [${fallbackValue}] `)) || fallbackValue : fallbackValue);

  const name = flags.name ?? (await question("Project name", defaultName(folder)));
  if (!NAME.test(name)) throw new UsageError(`Project name must be lowercase letters, digits and dashes: ${name}`);

  let rules = [];
  if (flags["rules-file"]) rules = (await readFile(flags["rules-file"], "utf8")).split("\n").map((line) => line.replace(/^\s*-\s*/, "").trim()).filter(Boolean);
  else if (interactive) rules = (await ask(context, "Project rules, separated by ';' (empty for none): ")).split(";").map((rule) => rule.trim()).filter(Boolean);

  let memory = flags.memory ? true : flags["no-memory"] ? false : null;
  if (memory === null) memory = interactive ? /^y(es)?$/i.test(await ask(context, "Enable long-term memory? [y/N] ")) : false;
  let minutes = Number(flags["memory-every"] ?? 10);
  if (memory && !flags["memory-every"] && interactive) minutes = Number((await ask(context, "Memory pass every how many minutes? [10] ")) || 10);
  if (!Number.isFinite(minutes) || minutes < 1) throw new UsageError("--memory-every takes minutes, 1 or more.");

  const ids = choices.map(([id]) => id).join(", ");
  const coordinator = pickInstance(choices, flags.coordinator ?? (await question(`Coordinator instance (${ids})`, choices[0][0])), "coordinator");
  const coordinatorModel = await pickModel(context, {
    flag: flags["coordinator-model"],
    flagName: "--coordinator-model",
    what: "Coordinator",
    instance: coordinator,
    interactive,
    find,
  });
  let memoryInstance = null;
  let memoryModel = null;
  if (memory) {
    memoryInstance = pickInstance(choices, flags["memory-provider"] ?? (await question(`Memory thread instance (${ids})`, coordinator[0])), "memory");
    memoryModel = await pickModel(context, {
      flag: flags["memory-model"],
      flagName: "--memory-model",
      what: "Memory thread",
      instance: memoryInstance,
      fallbackModel: memoryInstance[0] === coordinator[0] ? coordinatorModel : null,
      interactive,
      find,
    });
  }
  return { name, rules, memory, everyMs: Math.round(minutes * 60_000), coordinator, coordinatorModel, memoryInstance, memoryModel };
}

const selection = ([id], model) => ({ instanceId: id, model });
const threadOf = (result) => ({ threadId: result?.threadId ?? result?.thread?.id ?? result?.id, link: result?.link ?? result?.url ?? null });

export async function run(_name, _args, flags, context) {
  const folder = await realpath(context.cwd);
  const config = await readConfig(context);
  const here = await projectForFolder(config.projects.filter((project) => project?.name), folder);
  if (here) {
    context.err(`This folder is project ${here.name}. Use t3o upgrade.`);
    return 1;
  }
  const repoPath = await gitRoot(context);
  if (!repoPath) {
    context.err(`Not a git work tree: ${folder}. Run t3o init in the project's repository.`);
    return 1;
  }

  let t3Project;
  let t3Projects;
  try {
    ({ project: t3Project, list: t3Projects } = await findT3Project(context, folder, flags));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    context.err(error.message);
    context.err(fallback(context));
    return 1;
  }
  const id = projectId(t3Project);
  const taken = config.projects.find((project) => project?.projectId === id);
  if (taken) {
    context.err(`T3 project ${projectTitle(t3Project)} is already registered as ${taken.name}${taken.repoPath ? ` (${taken.repoPath})` : ""}.`);
    return 1;
  }

  const answer = await answers(context, flags, repoPath, modelFinder(context, t3Projects, id));
  if (config.projects.some((project) => project?.name === answer.name)) {
    context.err(`A project named ${answer.name} is already registered.`);
    return 1;
  }
  const projectDir = join(context.home, "projects", answer.name);
  if (await exists(projectDir)) {
    context.err(`${projectDir} already exists; remove it or pick another name.`);
    return 1;
  }
  const libraryPath = answer.memory ? join(projectDir, "library") : null;

  context.out(`Project ${answer.name}: T3 project ${projectTitle(t3Project)}, folder ${repoPath}`);
  context.out(
    `Coordinator on ${answer.coordinator[0]} (${answer.coordinatorModel}); memory ${answer.memory ? `every ${answer.everyMs / 60_000} min on ${answer.memoryInstance[0]} (${answer.memoryModel})` : "off"}; ${answer.rules.length} rule(s).`,
  );
  if (!(await confirm(context, "Create the coordinator thread and register the project?", { yes: flags.yes }))) {
    context.out("Nothing changed.");
    return 0;
  }

  let coordinator;
  try {
    coordinator = threadOf(
      await context.t3((call) =>
        call("t3_thread_launch", { projectId: id, title: "Orchestration", modelSelection: selection(answer.coordinator, answer.coordinatorModel) }),
      ),
    );
    if (!coordinator.threadId) throw new Error("T3 returned no thread id.");
  } catch (error) {
    context.err(`T3 could not create the coordinator: ${error.message}. Nothing was written.`);
    context.err(fallback(context));
    return 1;
  }

  try {
    const files = await renderReminders({
      pluginRoot: context.pluginRoot,
      projectName: answer.name,
      coordinatorThreadId: coordinator.threadId,
      libraryPath,
      repoPath,
      rules: answer.rules,
    });
    await mkdir(projectDir, { recursive: true });
    for (const [file, text] of Object.entries(files)) await writeFile(join(projectDir, file), text);
    if (libraryPath) await copyLibrary(context.pluginRoot, libraryPath, answer.name);
  } catch (error) {
    await rm(projectDir, { recursive: true, force: true });
    context.err(`Could not write the reminders: ${error.message}. The coordinator thread ${coordinator.threadId} exists in T3 and can be deleted there.`);
    return 1;
  }

  let memoryThreadId = null;
  if (answer.memory) {
    const message = memoryMessage({ projectName: answer.name, pluginRoot: context.pluginRoot, everyMs: answer.everyMs });
    try {
      const memory = threadOf(
        await context.t3((call) => call("t3_thread_launch", { projectId: id, title: "Memory", message, modelSelection: selection(answer.memoryInstance, answer.memoryModel) })),
      );
      memoryThreadId = memory.threadId ?? null;
      context.out(`Memory thread: ${memory.link ?? memoryThreadId} (it creates its own schedule; check it there)`);
    } catch (error) {
      context.err(`T3 could not create the memory thread: ${error.message}. Create a thread titled Memory and paste:\n${message}`);
    }
  }

  config.projects.push({
    name: answer.name,
    projectId: id,
    coordinatorThreadId: coordinator.threadId,
    memoryThreadId,
    excludedThreadIds: [],
    libraryPath,
    repoPath,
  });
  await writeConfig(context, config);
  context.out(`Registered ${answer.name}. Pin the coordinator in T3 and send it your first request.`);
  context.out(`Coordinator: ${coordinator.link ?? coordinator.threadId}`);
  return 0;
}
