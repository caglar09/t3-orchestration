import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BEGIN_MARKER = "# BEGIN t3-orchestration-codex";
export const END_MARKER = "# END t3-orchestration-codex";
export const HOOK_CONTEXT_SUBSTR = "hooks/context.mjs";
export const T3_HOOK_SUBSTR = "hooks/t3-context.mjs";

function isAbsolutePathToken(token) {
  return path.isAbsolute(token) || /^[A-Za-z]:[\\/]/.test(token);
}

/** Splits a shell-ish command into tokens, honoring '...' and "..." quoting. */
export function tokenizeCommand(command) {
  const tokens = [];
  const re = /'((?:[^']|'\\'')*)'|"([^"]*)"|(\S+)/g;
  let match;
  while ((match = re.exec(command)) !== null) {
    tokens.push((match[1] ?? match[2] ?? match[3]).replace(/'\\''/g, "'"));
  }
  return tokens;
}

function missingAbsolutePaths(tokens) {
  return tokens.filter((t) => isAbsolutePathToken(t) && !fs.existsSync(t));
}

function readHooksSafe(hooksPath) {
  if (!fs.existsSync(hooksPath)) return { exists: false, entries: [], error: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    const list = parsed?.hooks?.UserPromptSubmit;
    return { exists: true, entries: Array.isArray(list) ? list : [], error: null };
  } catch (err) {
    return { exists: true, entries: [], error: err.message };
  }
}

function hookCommands(entries, substr) {
  const out = [];
  for (const entry of entries) {
    if (!entry || !Array.isArray(entry.hooks)) continue;
    for (const h of entry.hooks) {
      if (h && typeof h.command === "string" && h.command.includes(substr)) out.push(h.command);
    }
  }
  return out;
}

function parseManagedToml(tomlPath) {
  if (!fs.existsSync(tomlPath)) return null;
  const content = fs.readFileSync(tomlPath, "utf8");
  if (!content.includes("[mcp_servers.t3o_codex]")) return null;
  const startIdx = content.indexOf(BEGIN_MARKER);
  const endIdx = content.indexOf(END_MARKER);
  const block = startIdx !== -1 && endIdx > startIdx ? content.slice(startIdx, endIdx) : content;
  const commandMatch = block.match(/^command\s*=\s*(".*")\s*$/m);
  const argsMatch = block.match(/^args\s*=\s*(\[.*\])\s*$/m);
  const sessionMatch = block.match(/^T3O_CODEX_HOST_SESSION_ID\s*=\s*"([^"]+)"/m);
  let command = null;
  let args = [];
  try { command = commandMatch ? JSON.parse(commandMatch[1]) : null; } catch { /* ignore */ }
  try { args = argsMatch ? JSON.parse(argsMatch[1]) : []; } catch { /* ignore */ }
  return { command, args, hostSessionId: sessionMatch ? sessionMatch[1] : null };
}

/**
 * Inspects how completely a project directory is wired for t3-orchestration Codex.
 * Pure read-only; never mutates files.
 * integration: "none" | "partial" | "full"
 */
export function inspectIntegration({ root, project = null, t3Project = null, t3Routing = null }) {
  const issues = [];
  const tomlPath = path.join(root, ".codex", "config.toml");
  const hooksPath = path.join(root, ".codex", "hooks.json");

  const mcp = parseManagedToml(tomlPath);
  const hooks = readHooksSafe(hooksPath);
  const standardCmds = hookCommands(hooks.entries, HOOK_CONTEXT_SUBSTR);
  const t3Cmds = hookCommands(hooks.entries, T3_HOOK_SUBSTR);

  const mcpMissing = mcp
    ? missingAbsolutePaths([...(mcp.command ? [mcp.command] : []), ...mcp.args])
    : [];
  const hookMissing = [...standardCmds, ...t3Cmds].flatMap((c) => missingAbsolutePaths(tokenizeCommand(c)));

  if (hooks.error) issues.push(`.codex/hooks.json is malformed: ${hooks.error}`);
  if (!project) issues.push(`Project is not registered in config.json. Run "t3o init ${root}".`);
  if (!mcp) issues.push('t3o_codex MCP server is not registered in .codex/config.toml. Run "t3o init" (or "update").');
  if (mcp && !mcp.hostSessionId) {
    issues.push("MCP entry has no T3O_CODEX_HOST_SESSION_ID; project_setup pairing will be rejected. Run \"t3o update\".");
  }
  if (mcp && project && mcp.hostSessionId && project.coordinatorSessionId && mcp.hostSessionId !== project.coordinatorSessionId) {
    issues.push("MCP T3O_CODEX_HOST_SESSION_ID does not match the registered coordinatorSessionId. Run \"t3o update\".");
  }
  if (standardCmds.length === 0 && t3Cmds.length === 0) {
    issues.push('No t3-orchestration UserPromptSubmit hook in .codex/hooks.json. Run "t3o init" (or "t3-hook" for T3 Code coordinators).');
  } else if (standardCmds.length === 0) {
    issues.push("Only the T3 reminder hook is installed; the standard Codex coordinator hook (hooks/context.mjs) is missing.");
  }
  for (const p of mcpMissing) issues.push(`MCP config references a path that does not exist: ${p}. Run "t3o update" from the current plugin checkout.`);
  for (const p of hookMissing) issues.push(`Hook command references a path that does not exist: ${p}. Run "t3o update" (or "t3-hook") again.`);

  // T3 Code mode: a Codex coordinator inside T3 Code uses the built-in t3-code MCP, so the
  // standalone t3o_codex bridge must NOT be present (the two reminders contradict each other).
  const t3Mode = t3Cmds.length > 0 && !mcp && standardCmds.length === 0;
  if (t3Mode) {
    const t3Issues = [];
    if (hooks.error) t3Issues.push(`.codex/hooks.json is malformed: ${hooks.error}`);
    if (!t3Project) {
      t3Issues.push('Project is not registered in ~/.t3-orchestration/config.json with coordinatorThreadId/projectId. Run the t3-setup skill inside T3 Code.');
    }
    for (const p of hookMissing) t3Issues.push(`Hook command references a path that does not exist: ${p}. Run "t3o t3-hook" again.`);
    const routeName = t3Project?.name;
    if (routeName && !t3Routing?.projects?.[routeName]?.tiers) {
      t3Issues.push(`No tier routing for "${routeName}". Run "t3o t3-route --project ${routeName} --set <tier>=<instance>:<model>:<effort>".`);
    }
    return {
      integration: t3Issues.length === 0 ? "full" : "partial",
      mode: "t3",
      issues: t3Issues,
      mcp: { configured: false, missingPaths: [] },
      hooks: { standard: false, t3: true, commands: t3Cmds, missingPaths: hookMissing },
    };
  }

  const anyPresent = Boolean(project) || Boolean(mcp) || standardCmds.length > 0 || t3Cmds.length > 0;
  const integration = !anyPresent ? "none" : issues.length === 0 ? "full" : "partial";

  return {
    integration,
    mode: "standalone",
    issues,
    mcp: mcp
      ? { configured: true, command: mcp.command, args: mcp.args, hostSessionId: mcp.hostSessionId, missingPaths: mcpMissing }
      : { configured: false, missingPaths: [] },
    hooks: {
      standard: standardCmds.length > 0,
      t3: t3Cmds.length > 0,
      commands: [...standardCmds, ...t3Cmds],
      missingPaths: hookMissing,
    },
  };
}

function readJsonOptional(file) {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  } catch {
    return null;
  }
}

/** Loads the T3 Code registration (config.json entry + routing) for a project root. */
export function loadT3Registration(
  root,
  {
    t3ConfigPath = path.join(os.homedir(), ".t3-orchestration", "config.json"),
    t3RoutingPath = path.join(os.homedir(), ".t3-orchestration", "t3-routing.json"),
  } = {},
) {
  const config = readJsonOptional(t3ConfigPath);
  const t3Routing = readJsonOptional(t3RoutingPath);
  const byRoot = Object.entries(t3Routing?.projects ?? {}).find(
    ([, v]) => v?.root && path.resolve(v.root) === root,
  )?.[0];
  const slug = path.basename(root).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const names = [byRoot, slug].filter(Boolean);
  const t3Project =
    (Array.isArray(config?.projects) &&
      config.projects.find((p) => names.includes(p?.name) && p.coordinatorThreadId && p.projectId)) ||
    null;
  return { t3Project, t3Routing };
}
