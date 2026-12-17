/** t3o doctor: what is set up on this machine, what is missing, and the command that fixes it. */
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

import { readEndpoint, readToken } from "../../codex/t3-client.mjs";
import { BEGIN, SERVER_NAME, codexHomes } from "../../codex/setup.mjs";
import { configDir, loaderPath, loaderSource } from "../../opencode/setup.mjs";
import { hasPluginDir, instances, readSettings, settingsPath } from "../claude-settings.mjs";
import { readConfig } from "../context.mjs";
import { pythonCommand } from "../python.mjs";

const exists = (path) => access(path).then(() => true, () => false);
const read = (path) => readFile(path, "utf8").catch(() => "");
const ok = (id, message) => ({ id, ok: true, level: "ok", message });
const bad = (id, level, message, fix) => ({ id, ok: false, level, message, ...(fix ? { fix } : {}) });

async function codexHooked(home) {
  const config = await read(join(home, "config.toml"));
  const hooks = await read(join(home, "hooks.json"));
  return config.includes(BEGIN) && hooks.includes(`"server": "${SERVER_NAME}"`);
}

/** Whether the Codex hooks and the OpenCode loader are in place (self-update reinstalls those). */
export async function installedProviders(context) {
  let settings = null;
  try {
    settings = await readSettings(context);
  } catch {
    // Treated as no instance.
  }
  let codex = false;
  if (instances(settings, "codex").length) {
    const homes = await codexHomes({ settingsPath: settingsPath(context), environment: context.env });
    codex = (await Promise.all(homes.map(codexHooked))).every(Boolean);
  }
  const opencode = (await read(loaderPath(configDir(context.env)))) === loaderSource(join(context.pluginRoot, "opencode", "plugin.mjs"));
  return { codex, opencode };
}

export async function runChecks(context, { online = false } = {}) {
  const checks = [];
  const add = (check) => checks.push(check);

  const major = Number(process.versions.node.split(".")[0]);
  add(major >= 22 ? ok("node", `Node ${process.versions.node}`) : bad("node", "error", `Node ${process.versions.node}; 22 or newer is needed.`));

  const python = await context.run(pythonCommand(context.env), ["--version"]);
  const pyVersion = /Python (\d+)\.(\d+)/.exec(`${python.stdout}${python.stderr}`);
  if (python.code !== 0 || !pyVersion) add(bad("python", "error", "python3 not found; memory and rules need Python 3.9 or newer."));
  else if (Number(pyVersion[1]) < 3 || (Number(pyVersion[1]) === 3 && Number(pyVersion[2]) < 9)) add(bad("python", "error", `Python ${pyVersion[1]}.${pyVersion[2]}; 3.9 or newer is needed.`));
  else add(ok("python", `Python ${pyVersion[1]}.${pyVersion[2]}`));

  const t3cli = await context.run("t3", ["--version"]);
  add(t3cli.code === 0 ? ok("t3-cli", "t3 command found") : bad("t3-cli", "warn", "t3 command not found; it issues the T3 token.", "curl -fsSL https://t3.codes/install.sh | sh"));

  let running = false;
  try {
    await readEndpoint(context.env);
    running = true;
    add(ok("t3-running", "T3 Code is running"));
  } catch {
    add(bad("t3-running", "error", "T3 Code is not running.", "Start T3 Code"));
  }

  const hasToken = await readToken(context.env).then(() => true, () => false);
  if (!hasToken) add(bad("t3-token", "error", "No T3 token.", "t3o install"));
  else if (!running) add(ok("t3-token", "token present (not checked: T3 is not running)"));
  else {
    try {
      await context.t3((call) => call("t3_project_list", {}));
      add(ok("t3-token", "T3 accepts the token"));
    } catch (error) {
      add(bad("t3-token", "error", `T3 refused the token: ${error.message}`, "t3o install"));
    }
  }

  let settings = null;
  try {
    settings = await readSettings(context);
  } catch (error) {
    add(bad("t3-settings", "error", error.message));
  }

  const claude = instances(settings, "claudeAgent");
  const missing = claude.filter(([, instance]) => !hasPluginDir(instance.config?.launchArgs, context.pluginRoot)).map(([id]) => id);
  if (claude.length === 0) add(ok("claude-plugin-dir", "no Claude instance in T3"));
  else if (missing.length) add(bad("claude-plugin-dir", "error", `--plugin-dir ${context.pluginRoot} missing on: ${missing.join(", ")}`, "t3o install claude"));
  else add(ok("claude-plugin-dir", `plugin loaded by ${claude.map(([id]) => id).join(", ")}`));

  const codex = instances(settings, "codex");
  if (codex.length === 0) add(ok("codex-hooks", "no Codex instance in T3"));
  else {
    const homes = await codexHomes({ settingsPath: settingsPath(context), environment: context.env });
    const unhooked = [];
    for (const home of homes) if (!(await codexHooked(home))) unhooked.push(home);
    add(unhooked.length ? bad("codex-hooks", "error", `t3o server or hooks missing in: ${unhooked.join(", ")}`, "t3o install codex") : ok("codex-hooks", `hooks in ${homes.join(", ")}`));
    const shadows = codex.map(([, instance]) => instance.config?.shadowHomePath).filter((value) => typeof value === "string" && value.trim());
    const bare = [];
    for (const shadow of shadows) if (!(await codexHooked(shadow))) bare.push(shadow);
    add(bare.length ? bad("codex-shadow-homes", "warn", `no t3o hooks in shadow home: ${bare.join(", ")} (Codex may run from it)`) : ok("codex-shadow-homes", shadows.length ? "shadow homes have the hooks" : "no shadow home"));
  }

  const loader = loaderPath(configDir(context.env));
  const loaderText = await read(loader);
  const expected = loaderSource(join(context.pluginRoot, "opencode", "plugin.mjs"));
  const hasOpenCode = Object.values(settings?.providerInstances ?? {}).some((instance) => /opencode/i.test(instance?.driver ?? ""));
  if (loaderText === expected) add(ok("opencode-loader", `loader at ${loader}`));
  else if (loaderText) add(bad("opencode-loader", "warn", `loader at ${loader} points to another clone`, "t3o install opencode"));
  else if (hasOpenCode) add(bad("opencode-loader", "warn", "OpenCode instance without the loader", "t3o install opencode"));
  else add(ok("opencode-loader", "not installed (no OpenCode instance)"));

  let projects = [];
  try {
    projects = (await readConfig(context)).projects.filter((project) => project?.name);
    add(ok("config", `${projects.length} project${projects.length === 1 ? "" : "s"} in ${join(context.home, "config.json")}`));
  } catch (error) {
    add(bad("config", "error", error.message));
  }

  const missingFiles = [];
  for (const project of projects) {
    for (const file of ["coordinator.md", "worker.md"]) {
      const path = join(context.home, "projects", project.name, file);
      if (!(await exists(path))) missingFiles.push(path);
    }
    if (project.libraryPath && !(await exists(project.libraryPath))) missingFiles.push(project.libraryPath);
  }
  if (projects.length) add(missingFiles.length ? bad("project-files", "error", `missing: ${missingFiles.join(", ")}`) : ok("project-files", "reminders and libraries present"));

  for (const project of projects) {
    if (!project.repoPath) add(bad("project-repo", "warn", `${project.name} is not linked to a folder`, `t3o projects link --project ${project.name}`));
    else if (!(await exists(project.repoPath))) add(bad("project-repo", "warn", `${project.name}: folder missing: ${project.repoPath}`, `t3o projects link --project ${project.name} --path <dir>`));
  }
  if (projects.length && !checks.some((check) => check.id === "project-repo")) add(ok("project-repo", "every project is linked"));

  if (online) {
    const fetch = await context.run("git", ["-C", context.pluginRoot, "fetch", "--quiet"]);
    const count = await context.run("git", ["-C", context.pluginRoot, "rev-list", "--count", "HEAD..@{u}"]);
    const behind = Number(count.stdout.trim());
    if (fetch.code !== 0 || count.code !== 0) add(bad("clone-behind", "warn", "could not compare the clone with its upstream"));
    else add(behind > 0 ? bad("clone-behind", "warn", `the clone is ${behind} commits behind`, "t3o self-update") : ok("clone-behind", "the clone is up to date"));
  }
  return checks;
}

export async function run(_name, _args, flags, context) {
  const checks = await runChecks(context, { online: flags.online });
  if (flags.json) context.out(JSON.stringify(checks, null, 2));
  else {
    const width = Math.max(...checks.map((check) => check.id.length));
    for (const check of checks) {
      context.out(`${check.level.padEnd(5)} ${check.id.padEnd(width)}  ${check.message}`);
      if (check.fix) context.out(`${" ".repeat(width + 8)}fix: ${check.fix}`);
    }
    const onPath = await context.run("sh", ["-c", "command -v t3o"]);
    if (onPath.code !== 0) context.out(`\nt3o is not on the PATH. Run "npm link" in ${context.pluginRoot}, or: alias t3o='node ${join(context.pluginRoot, "bin", "t3o.mjs")}'`);
  }
  return checks.some((check) => !check.ok && check.level === "error") ? 1 : 0;
}
