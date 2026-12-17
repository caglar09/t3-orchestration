/**
 * t3o self-update: pulls the clone (fast-forward only), runs npm install when the dependencies
 * changed, re-runs the Codex/OpenCode setup that was installed, then shows what `upgrade --all`
 * would change and asks before applying it. The new code runs in a new process.
 */
import { join } from "node:path";

import { confirm } from "../confirm.mjs";
import { installedProviders } from "./doctor.mjs";

export async function run(_name, _args, flags, context) {
  const root = context.pluginRoot;
  const git = (...args) => context.run("git", ["-C", root, ...args]);

  const status = await git("status", "--porcelain");
  if (status.code !== 0) {
    context.err(`${root} is not a git clone: ${status.stderr.trim()}`);
    return 1;
  }
  if (status.stdout.trim()) {
    context.err("The clone has local changes; commit or stash them first.");
    return 1;
  }
  if ((await git("symbolic-ref", "-q", "HEAD")).code !== 0) {
    context.err("The clone is not on a branch; check out a branch first.");
    return 1;
  }
  const before = (await git("rev-parse", "HEAD")).stdout.trim();
  const installed = await installedProviders(context);

  const pull = await git("pull", "--ff-only", "--quiet");
  if (pull.code !== 0) {
    context.err(`git pull failed: ${(pull.stderr || pull.stdout).trim()}`);
    return 1;
  }
  const after = (await git("rev-parse", "HEAD")).stdout.trim();
  if (after === before) {
    context.out("Already up to date.");
    return 0;
  }
  context.out(`Updated ${before.slice(0, 7)}..${after.slice(0, 7)}`);
  const files = (await git("diff", "--name-only", before, after)).stdout.split("\n").filter(Boolean);
  const templates = files.filter((file) => file.startsWith("templates/"));
  if (templates.length) {
    context.out("Template changes:");
    for (const file of templates) context.out(`  ${file}`);
  }

  if (files.some((file) => file === "package.json" || file === "package-lock.json")) {
    context.out("Dependencies changed: npm install");
    const npm = await context.run("npm", ["install"], { cwd: root });
    if (npm.code !== 0) {
      context.err(`npm install failed: ${npm.stderr.trim()}`);
      return 1;
    }
  }
  for (const provider of ["codex", "opencode"]) {
    if (!installed[provider]) continue;
    const code = await context.interactive(process.execPath, [join(root, provider, "setup.mjs"), "install"], { cwd: root, env: context.env });
    if (code !== 0) return code;
  }

  const t3o = (...args) => [process.execPath, [join(root, "bin", "t3o.mjs"), ...args], { cwd: context.cwd, env: context.env }];
  const preview = await context.run(...t3o("upgrade", "--all", "--dry-run"));
  if (preview.stdout) context.stdout.write(preview.stdout);
  if (preview.code !== 0) {
    if (preview.stderr) context.stderr.write(preview.stderr);
    return preview.code;
  }
  if (preview.stdout.includes("Nothing to change.")) return 0;
  if (!flags.yes && !context.isTTY) {
    context.out('Run "t3o upgrade --all" to apply.');
    return 0;
  }
  if (!(await confirm(context, "Apply these reminder changes?", { yes: flags.yes }))) {
    context.out('Nothing changed. Run "t3o upgrade --all" later to apply.');
    return 0;
  }
  return context.interactive(...t3o("upgrade", "--all", "--yes"));
}
