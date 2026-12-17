/**
 * Codex counterpart of hooks/register.mjs: the same role detection and the same end-of-turn
 * signal, for Codex threads inside T3 Code. Codex runs these through `mcp_tool` hooks on the
 * `t3o` server (codex/server.mjs). The thread is identified by `T3CODE_THREAD_ID`, which T3 sets
 * itself in the environment of each Codex thread's stdio MCP servers; the model cannot change it.
 *
 * Both functions return the hook's JSON output and fail open: a missing config, an unreachable
 * T3 or a refused call gives a neutral output, never a blocked prompt or turn.
 */
import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { isValidProject, pendingRulesLine, scopeFor, signalMessage } from "../hooks/register.mjs";
import { readEndpoint, readToken, withT3 } from "./t3-client.mjs";

const NEUTRAL = Object.freeze({ continue: true });
const CLI_TIMEOUT_MS = 8000;

/** T3's `t3` CLI: `T3O_T3_BIN`, else the installer's `~/.local/bin/t3`, else the PATH. */
export async function t3Binary(environment = process.env) {
  if (environment.T3O_T3_BIN?.trim()) return environment.T3O_T3_BIN.trim();
  const installed = join(environment.HOME || homedir(), ".local", "bin", "t3");
  try {
    await access(installed);
    return installed;
  } catch {
    return "t3";
  }
}

/**
 * Sends through `t3 thread send`, which runs as the machine's owner with full access. The hooks'
 * own token is capped at approval-required, and T3 refuses it a send to a thread that runs in
 * full access (the usual coordinator).
 */
export async function sendWithCli(threadId, message, environment = process.env) {
  const binary = await t3Binary(environment);
  await new Promise((done, fail) => {
    execFile(binary, ["thread", "send", threadId, message], { env: environment, timeout: CLI_TIMEOUT_MS }, (error, _stdout, stderr) =>
      error ? fail(new Error(`t3 thread send failed: ${(stderr || error.message).trim().slice(0, 300)}`)) : done());
  });
}

export function configDirectory(environment = process.env) {
  return environment.T3O_HOME?.trim() || join(homedir(), ".t3-orchestration");
}

async function readProjects(directory) {
  let config;
  try {
    config = JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
  } catch {
    return [];
  }
  return (Array.isArray(config.projects) ? config.projects : []).filter(isValidProject);
}

/** Reads the thread and its first message the way the Claude mod does, then classifies it. */
export async function scopeOf(threadId, projects, call) {
  const readArgs = { threadId, limit: 1, maxCharsPerItem: 1, runLimit: 1 };
  let page;
  try {
    page = await call("t3_thread_read", { ...readArgs, beforePosition: 1 });
  } catch {
    page = await call("t3_thread_read", readArgs);
  }
  if (page?.thread?.threadId !== threadId) return null;
  const scope = scopeFor(page, projects);
  return scope ? { ...scope, threadId, title: page.thread.title } : null;
}

/** Default dependencies; tests replace them. */
export async function defaultConnect(environment = process.env) {
  const endpoint = await readEndpoint(environment);
  const token = await readToken(environment);
  return (work) => withT3({ endpoint, token }, work);
}

export async function promptContext({ environment = process.env, connect = defaultConnect } = {}) {
  try {
    const threadId = environment.T3CODE_THREAD_ID?.trim();
    if (!threadId) return NEUTRAL;
    const directory = configDirectory(environment);
    const projects = await readProjects(directory);
    if (projects.length === 0) return NEUTRAL;
    const session = await connect(environment);
    const scope = await session((call) => scopeOf(threadId, projects, call));
    if (!scope) return NEUTRAL;
    let context = await readFile(join(directory, "projects", scope.project.name, `${scope.role}.md`), "utf8");
    if (scope.role === "coordinator") {
      // Fails open: an unreadable queue leaves the reminder as it is.
      const queue = await readFile(join(directory, "projects", scope.project.name, "rule-candidates.json"), "utf8").catch(() => null);
      const line = queue === null ? null : pendingRulesLine(queue);
      if (line) context = `${context}\n\n${line}`;
    }
    return {
      continue: true,
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context },
    };
  } catch {
    return NEUTRAL;
  }
}

export async function turnStop({ environment = process.env, connect = defaultConnect, sendFallback = sendWithCli, turnId, log = () => {} } = {}) {
  try {
    const threadId = environment.T3CODE_THREAD_ID?.trim();
    if (!threadId) return NEUTRAL;
    const projects = await readProjects(configDirectory(environment));
    if (projects.length === 0) return NEUTRAL;
    const session = await connect(environment);
    await session(async (call) => {
      const scope = await scopeOf(threadId, projects, call);
      if (scope?.role !== "worker") return;
      const message = signalMessage(threadId, scope.title);
      try {
        await call("t3_thread_send", {
          threadId: scope.project.coordinatorThreadId,
          // Queue mode keeps an active coordinator turn intact.
          mode: "queue",
          clientRequestId: `t3o-signal:${threadId}:${turnId || Date.now()}`,
          message,
        });
      } catch (error) {
        // Typically a full-access coordinator, above the token's limit. The CLI also queues.
        log(`MCP send refused (${error instanceof Error ? error.message : String(error)}); using t3 thread send.`);
        await sendFallback(scope.project.coordinatorThreadId, message, environment);
      }
    });
  } catch (error) {
    log(`Automatic T3 signal unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  return NEUTRAL;
}
