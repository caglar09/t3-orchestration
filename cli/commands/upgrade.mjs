/** t3o upgrade: reminders up to the templates, for this folder's project or every project. */
import { access } from "node:fs/promises";

import { applyUpgrade, formatChange, planUpgrade } from "../../scripts/upgrade-reminders.mjs";
import { confirm } from "../confirm.mjs";
import { resolveProjects } from "../scope.mjs";

export async function run(_name, _args, flags, context) {
  const { projects } = await resolveProjects(context, flags, { outside: "all" });
  const dryRun = Boolean(flags["dry-run"]);
  const plans = [];
  for (const project of projects) {
    const changes = await planUpgrade(project, { home: context.home, pluginRoot: context.pluginRoot });
    if (project.repoPath && !(await access(project.repoPath).then(() => true, () => false))) {
      changes.push({ project: project.name, kind: "skipped", label: project.name, reason: `repoPath missing: ${project.repoPath}` });
    }
    plans.push({ project, changes });
  }
  const all = plans.flatMap((plan) => plan.changes);
  const pending = plans.filter((plan) => plan.changes.some((change) => change.kind !== "skipped"));

  if (flags.json) {
    context.out(JSON.stringify(all.map(({ next, ...change }) => change), null, 2));
  }
  const show = (options) => {
    if (!flags.json) for (const change of all) context.out(formatChange(change, options));
  };
  if (dryRun || pending.length === 0) {
    show({ dryRun });
    if (pending.length === 0 && !flags.json) context.out("Nothing to change.");
    return 0;
  }
  if (pending.length > 1) {
    show({ dryRun: true });
    const question = `Apply to ${pending.length} projects?`;
    if (!(await confirm(context, question, { yes: flags.yes }))) {
      context.out("Nothing changed.");
      return 0;
    }
  }
  for (const plan of pending) await applyUpgrade(plan.changes);
  if (pending.length > 1 || flags.json) {
    if (!flags.json) context.out("Applied.");
  } else {
    show({ dryRun: false });
  }
  return 0;
}
