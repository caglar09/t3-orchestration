/**
 * Codex counterpart of hooks/register.mjs: the same role detection and the same end-of-turn
 * signal, for Codex threads inside T3 Code. Codex runs these through `mcp_tool` hooks on the
 * `t3o` server (codex/server.mjs). The thread is identified by `T3CODE_THREAD_ID`, which T3 sets
 * itself in the environment of each Codex thread's stdio MCP servers; the model cannot change it.
 *
 * Both functions return the hook's JSON output and fail open: a missing config, an unreachable
 * T3 or a refused call gives a neutral output, never a blocked prompt or turn.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { isValidProject, scopeFor, signalMessage } from "../hooks/register.mjs";
import { readEndpoint, readToken, withT3 } from "./t3-client.mjs";

const NEUTRAL = Object.freeze({ continue: true });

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
    const context = await readFile(join(directory, "projects", scope.project.name, `${scope.role}.md`), "utf8");
    return {
      continue: true,
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context },
    };
  } catch {
    return NEUTRAL;
  }
}

export async function turnStop({ environment = process.env, connect = defaultConnect, turnId, log = () => {} } = {}) {
  try {
    const threadId = environment.T3CODE_THREAD_ID?.trim();
    if (!threadId) return NEUTRAL;
    const projects = await readProjects(configDirectory(environment));
    if (projects.length === 0) return NEUTRAL;
    const session = await connect(environment);
    await session(async (call) => {
      const scope = await scopeOf(threadId, projects, call);
      if (scope?.role !== "worker") return;
      await call("t3_thread_send", {
        threadId: scope.project.coordinatorThreadId,
        // Queue mode keeps an active coordinator turn intact.
        mode: "queue",
        clientRequestId: `t3o-signal:${threadId}:${turnId || Date.now()}`,
        message: signalMessage(threadId, scope.title),
      });
    });
  } catch (error) {
    log(`Automatic T3 signal unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  return NEUTRAL;
}
