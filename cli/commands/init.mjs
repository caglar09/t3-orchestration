/**
 * t3o init: registers the current folder as a new project. It finds the folder's T3 project,
 * asks the setup questions (or reads them from flags), creates the coordinator thread in T3,
 * writes the reminders (and the library), launches the memory thread, and writes config.json
 * last. When T3 cannot create the coordinator, nothing is written and the setup skill's prompt
 * is printed to paste into a thread instead.
 */
import { access, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { modelCatalog } from "../catalog.mjs";
import { instances, readSettings } from "../claude-settings.mjs";
import { ask, confirm } from "../confirm.mjs";
import { readConfig, writeConfig } from "../context.mjs";
import { UsageError } from "../errors.mjs";
import { ACCESS_LEVELS, FULL_ACCESS, accessFromFlag, accessLabel, startMemoryThread } from "../memory-access.mjs";
import { modelFinder } from "../models.mjs";
import { isCoordinatorDriver, memorySupport } from "../providers.mjs";
import { select } from "../select.mjs";
import { projectForFolder } from "../scope.mjs";
import { listT3Projects, projectFolder, projectId, projectTitle, threadOf } from "../t3.mjs";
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
  const items = list.map((project) => ({ label: projectTitle(project), value: projectId(project), hint: projectFolder(project) ?? projectId(project) }));
  return list[await select(context, "No T3 project has this folder. Which one is it?", items, 0)];
}

/**
 * The instance: the flag, else a pick from `choices` (`initial` marked) in a terminal, else
 * `initial`. `kinds` names the choices in errors; `extraHint` adds a word to an entry's hint.
 */
async function pickInstance(context, choices, { wanted, what, kinds, title, initial, interactive, extraHint = () => null }) {
  if (wanted) {
    const found = choices.find(([id]) => id === wanted);
    if (!found) throw new UsageError(`No enabled ${kinds ? `${kinds} ` : ""}instance ${wanted} in T3's settings (${what}).`);
    return found;
  }
  const start = Math.max(0, choices.findIndex(([id]) => id === initial));
  if (!interactive) return choices[start];
  const items = choices.map(([id, instance]) => ({
    label: id,
    value: id,
    hint: [instance.displayName, instance.driver, extraHint(instance)].filter(Boolean).join(" · "),
  }));
  return choices[await select(context, title, items, start)];
}

const OTHER = Symbol("other model");

/**
 * The model for `instance`: the flag, else a pick from the models T3 lists for that instance
 * (marked: the model T3 last used there, else T3's first), else a typed name when T3 lists none.
 * With --yes the default is taken without asking; a terminal is still asked when there is none.
 * T3 refuses a launch without a model, so none is a usage error.
 */
async function pickModel(context, { flag, flagName, what, instance, fallbackModel, interactive, find, catalog }) {
  if (flag) return flag;
  const [id, { driver }] = instance;
  const { models, source } = catalog(id, driver);
  const used = fallbackModel ?? (await find(id, driver));
  const found = used ?? models[0]?.slug ?? null;
  let model = found;
  if (interactive || (context.isTTY && !found)) {
    if (models.length > 0) {
      const list = used && !models.some((entry) => entry.slug === used) ? [{ slug: used, name: used }, ...models] : models;
      const items = [
        ...list.map((entry) => ({ label: entry.slug, value: entry.slug, hint: [entry.name !== entry.slug ? entry.name : null, entry.slug === used ? "last used" : null].filter(Boolean).join(" · ") })),
        { label: "Another model (type its name)", value: OTHER },
      ];
      const at = await select(context, `${what} model for ${id}${source === "manifest" ? " (from T3's model manifest)" : ""}`, items, Math.max(0, list.findIndex((entry) => entry.slug === found)));
      model = items[at].value === OTHER ? await ask(context, `${what} model for ${id}: `) : items[at].value;
    } else {
      context.out(`T3 lists no models for ${id}; type the name shown in T3's model picker.`);
      const prompt = found ? `${what} model for ${id} [${found}] ` : `${what} model for ${id}: `;
      model = (await ask(context, prompt)) || found;
    }
  }
  if (!model) throw new UsageError(`T3 needs a model for ${id}. Pass ${flagName} <model> (the name in T3's model picker for that instance).`);
  return model;
}

async function answers(context, flags, folder, find, catalog) {
  const settings = await readSettings(context);
  const enabled = instances(settings);
  const choices = enabled.filter(([, instance]) => isCoordinatorDriver(instance.driver));
  if (choices.length === 0) throw new Error("T3's settings have no enabled Claude or Codex instance to run the coordinator.");
  const interactive = context.isTTY && !flags.yes;
  const accessFlag = flags["memory-access"] === undefined ? null : accessFromFlag(flags["memory-access"]);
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

  const coordinator = await pickInstance(context, choices, {
    wanted: flags.coordinator,
    what: "coordinator",
    kinds: "Claude or Codex",
    title: "Coordinator instance",
    initial: choices[0][0],
    interactive,
  });
  const coordinatorModel = await pickModel(context, {
    flag: flags["coordinator-model"],
    flagName: "--coordinator-model",
    what: "Coordinator",
    instance: coordinator,
    interactive,
    find,
    catalog,
  });
  let memoryInstance = null;
  let memoryModel = null;
  let memoryAccess = null;
  if (memory) {
    // Any enabled instance can run the memory thread: it uses T3's tools and python3, not the plugin.
    memoryInstance = await pickInstance(context, enabled, {
      wanted: flags["memory-provider"],
      what: "memory",
      kinds: "",
      title: "Memory thread instance",
      initial: coordinator[0],
      interactive,
      extraHint: (instance) => memorySupport(instance.driver).hint,
    });
    const support = memorySupport(memoryInstance[1].driver);
    if (support.note) context.out(support.note);
    memoryModel = await pickModel(context, {
      flag: flags["memory-model"],
      flagName: "--memory-model",
      what: "Memory thread",
      instance: memoryInstance,
      fallbackModel: memoryInstance[0] === coordinator[0] ? coordinatorModel : null,
      interactive,
      find,
      catalog,
    });
    memoryAccess = accessFlag ?? FULL_ACCESS;
    if (!accessFlag && interactive) {
      memoryAccess = ACCESS_LEVELS[await select(context, "Memory thread permission level", ACCESS_LEVELS, 0)].value;
    }
  }
  return { name, rules, memory, everyMs: Math.round(minutes * 60_000), coordinator, coordinatorModel, memoryInstance, memoryModel, memoryAccess };
}

const selection = ([id], model) => ({ instanceId: id, model });

/** Says which permission level the memory thread got, and how to change it when it is not the chosen one. */
function reportAccess(context, wanted, { mode, reason }) {
  const label = accessLabel(wanted);
  if (mode === wanted) context.out(`Memory thread permission: ${label}.`);
  else if (mode) {
    context.out(
      `The memory thread opened as ${accessLabel(mode)}, not ${label}${reason ? ` (${reason})` : ""}: ` +
        `open it in T3 Code and pick ${label} in the permission picker under the message box.`,
    );
  } else context.out(`Could not read the memory thread's permission level: check in T3 Code that it is ${label}.`);
}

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

  const answer = await answers(context, flags, repoPath, modelFinder(context, t3Projects, id), await modelCatalog(context));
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
    `Coordinator on ${answer.coordinator[0]} (${answer.coordinatorModel}); memory ${answer.memory ? `every ${answer.everyMs / 60_000} min on ${answer.memoryInstance[0]} (${answer.memoryModel}), ${accessLabel(answer.memoryAccess)}` : "off"}; ${answer.rules.length} rule(s).`,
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
      const memory = await startMemoryThread(context, {
        projectId: id,
        cwd: projectFolder(t3Project) ?? repoPath,
        message,
        instanceId: answer.memoryInstance[0],
        model: answer.memoryModel,
        access: answer.memoryAccess,
      });
      memoryThreadId = memory.threadId;
      if (memory.error) {
        context.err(`t3 thread start reported an error (${memory.error}). Check the Memory thread in T3 Code before using it.`);
      }
      if (memoryThreadId) {
        context.out(`Memory thread: ${memory.link ?? memoryThreadId} (it creates its own schedule; check it there)`);
        reportAccess(context, answer.memoryAccess, memory);
      } else {
        context.err(`Set memoryThreadId for ${answer.name} in ${join(context.home, "config.json")} to the Memory thread's id.`);
      }
      if (!memorySupport(answer.memoryInstance[1].driver).tested) {
        context.out(
          "Check its first answer: it should give a schedule id. If it says schedule_task is missing or it was asked for a permission, " +
            "that provider cannot run passes on its own; passes then run only when you ask in that thread.",
        );
      }
    } catch (error) {
      context.err(
        `T3 could not create the memory thread: ${error.message}. Create a thread titled Memory, set it to ${accessLabel(answer.memoryAccess)} and paste:\n${message}`,
      );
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
