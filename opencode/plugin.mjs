/**
 * OpenCode counterpart of hooks/register.mjs and codex/hooks.mjs: the same role detection, the
 * same reminders and the same end-of-turn signal, for OpenCode threads inside T3 Code.
 *
 * T3 runs OpenCode in one of two ways, and the plugin finds the T3 thread of a session in each:
 * - T3's OpenCode provider: one shared `opencode serve` process for every thread. T3 registers
 *   one MCP server per thread, named `t3-code-<key>` (key: first 16 hex of sha256(threadId), or the
 *   sanitized thread id), and allows it
 *   in that session's permissions. The plugin reads the name from the session and finds the
 *   thread among the configured projects' threads by the same hash.
 * - OpenCode through ACP: one `opencode acp` process per thread, with `T3CODE_THREAD_ID` set.
 *
 * | Claude Code     | OpenCode V2                                                           |
 * | :-------------- | :-------------------------------------------------------------------- |
 * | prompt.submit   | `session.hook("prompt")` resolves the role, `context` adds the reminder |
 * | Stop            | `session.hook("experimental.idle")`: before idle, not on interrupt/failure |
 *
 * Everything fails open: a session hook that throws would fail OpenCode's execution, so every
 * hook catches. Diagnostics go to `~/.t3-orchestration/opencode.log`.
 */
import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";

import { isValidProject } from "../hooks/register.mjs";
import { configDirectory, defaultConnect, promptContext, turnStop } from "../codex/hooks.mjs";
import { withT3 } from "../codex/t3-client.mjs";

const PLUGIN_ID = "t3-orchestration";
// `t3-code-<key>_*`: the key is the first 16 hex of sha256(threadId), or in other T3 builds the
// thread id itself with characters outside [A-Za-z0-9-] replaced by "_" (`mcp:<uuid>` → `mcp_<uuid>`).
const SERVER_RULE = /^t3-code-([A-Za-z0-9_-]+)_\*$/;
const LIST_PAGES = 5;
const WAIT_TOOL = /t3_thread_wait$/;
export const WAIT_REFUSAL =
  "t3-orchestration: a coordinator does not wait for workers. End your turn now; the worker's [T3O_SIGNAL_V1] message wakes you when it finishes a turn.";

/** The role a reminder is for, from the marker on its first line. */
export function roleOf(reminder) {
  if (typeof reminder !== "string") return null;
  if (reminder.includes("[T3O_COORDINATOR_V1]")) return "coordinator";
  if (reminder.includes("[T3O_WORKER_V1]")) return "worker";
  return null;
}

/** A short, secret-free summary of a session for the log. */
function describe(session) {
  const info = session?.data ?? session;
  if (!info || typeof info !== "object") return "session.get returned nothing";
  const rules = Array.isArray(info.permissions) ? info.permissions : [];
  return JSON.stringify({
    keys: Object.keys(info).slice(0, 20),
    title: typeof info.title === "string" ? info.title.slice(0, 60) : undefined,
    parentID: info.parentID,
    rules: rules.slice(0, 12).map((rule) => `${rule?.action}:${rule?.effect}`),
  });
}

export const threadHash = (threadId) => createHash("sha256").update(threadId).digest("hex").slice(0, 16);
const sanitized = (threadId) => threadId.replace(/[^A-Za-z0-9-]/g, "_");

/** Whether `key`, from a `t3-code-<key>` server name, names this thread. */
export const keyMatches = (key, threadId) => key === threadHash(threadId) || key === sanitized(threadId);

/** The hash of the thread's T3 MCP server, from the session's permission rules. */
export function hashFromSession(session) {
  const rules = session?.permissions ?? session?.data?.permissions ?? [];
  for (const rule of Array.isArray(rules) ? rules : []) {
    const match = typeof rule?.action === "string" && rule.effect === "allow" ? SERVER_RULE.exec(rule.action) : null;
    if (match) return match[1];
  }
  return null;
}

/** The thread's own T3 connection under ACP, else the local token setup issued. */
export async function connectFor(environment = process.env) {
  const endpoint = environment.T3_ACP_MCP_ENDPOINT?.trim();
  const authorization = environment.T3_ACP_MCP_AUTHORIZATION?.trim();
  if (endpoint && authorization) {
    const token = authorization.replace(/^Bearer\s+/i, "");
    return (work) => withT3({ endpoint, token }, work);
  }
  return defaultConnect(environment);
}

async function readProjects(environment) {
  try {
    const config = JSON.parse(await readFile(join(configDirectory(environment), "config.json"), "utf8"));
    return (Array.isArray(config.projects) ? config.projects : []).filter(isValidProject);
  } catch {
    return [];
  }
}

/** Finds the configured project's thread whose id hashes to `hash`. */
export async function threadForHash(hash, { environment, connect }) {
  const projects = await readProjects(environment);
  for (const project of projects) {
    if (keyMatches(hash, project.coordinatorThreadId)) return project.coordinatorThreadId;
  }
  if (projects.length === 0) return null;
  const session = await connect(environment);
  return session(async (call) => {
    for (const project of projects) {
      let cursor;
      for (let page = 0; page < LIST_PAGES; page += 1) {
        const result = await call("t3_thread_list", { projectId: project.projectId, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
        const found = (result?.threads ?? []).find((thread) => keyMatches(hash, thread.threadId));
        if (found) return found.threadId;
        if (result?.nextCursor == null) break;
        cursor = result.nextCursor;
      }
    }
    return null;
  });
}

export function createPlugin({ environment = process.env, connect = connectFor, signal = turnStop, context = promptContext, now = () => new Date() } = {}) {
  const logPath = join(configDirectory(environment), "opencode.log");
  const log = (line) => appendFile(logPath, `${now().toISOString()} ${line}\n`).catch(() => {});
  const processThread = environment.T3CODE_THREAD_ID?.trim() || null;

  // sessionID → { threadId, reminder, role, turn }. `threadId` is null for a session that is not
  // a T3 thread's own (a subagent, or OpenCode used outside T3). `turn` is the id of the last user
  // message, so every idle of one turn (it runs again when a subagent of the session finishes)
  // shares one request id, and a restarted OpenCode never reuses one that T3 already deduplicated.
  const sessions = new Map();
  const loggedTools = new Set();

  async function sessionState(ctx, sessionID) {
    const known = sessions.get(sessionID);
    if (known && known.threadId !== undefined) return known;
    const state = known ?? { threadId: undefined, reminder: null, role: null, turn: null };
    sessions.set(sessionID, state);
    let session = null;
    try {
      session = await ctx.session.get({ sessionID });
    } catch (error) {
      log(`session.get failed for ${sessionID}: ${error?.message ?? error}`);
    }
    if (session?.parentID ?? session?.data?.parentID) {
      state.threadId = null;
      log(`session ${sessionID} is a subagent: skipped`);
    } else if (processThread) {
      state.threadId = processThread;
    } else {
      const hash = hashFromSession(session);
      if (!hash) {
        // T3 may write the session's permissions after creating it: look again at the next hook.
        if (!state.noHashLogged) log(`session ${sessionID} has no T3 MCP permission yet (not a T3 thread, or not set up yet): ${describe(session)}`);
        state.noHashLogged = true;
        return state;
      }
      try {
        state.threadId = await threadForHash(hash, { environment, connect });
      } catch (error) {
        // Unknown for now: try again at the next hook rather than mark the session as foreign.
        log(`thread lookup failed for ${sessionID} (server t3-code-${hash}): ${error?.message ?? error}`);
        return state;
      }
      if (!state.threadId) log(`no configured thread matches t3-code-${hash} (session ${sessionID})`);
    }
    if (state.threadId) log(`session ${sessionID} is T3 thread ${state.threadId}`);
    return state;
  }

  const forThread = (threadId) => ({ ...environment, T3CODE_THREAD_ID: threadId });

  return {
    id: PLUGIN_ID,
    setup: async (ctx) => {
      log(`loaded: opencode=${ctx.app?.version ?? "?"} mode=${processThread ? `acp thread=${processThread}` : "shared server"}`);

      await ctx.session.hook("prompt", async (event) => {
        try {
          const state = await sessionState(ctx, event.sessionID);
          if (!state.threadId) return;
          const first = state.turn === null;
          state.turn = event.messageID ?? `${Date.now()}`;
          const output = await context({ environment: forThread(state.threadId), connect });
          state.reminder = output?.hookSpecificOutput?.additionalContext ?? null;
          state.role = roleOf(state.reminder);
          if (first) log(`reminder for ${state.threadId}: ${state.role ?? "none (not a coordinator or worker)"}`);
        } catch (error) {
          log(`prompt hook failed: ${error?.message ?? error}`);
        }
      });

      // A coordinator that waits for its worker holds its own turn until the worker ends, and
      // models do it despite the reminder. Refuse the call; the worker's signal wakes it instead.
      await ctx.tool.hook("execute.before", async (event) => {
        if (!WAIT_TOOL.test(String(event?.tool ?? ""))) return;
        if (sessions.get(event.sessionID)?.role !== "coordinator") return;
        log(`refused ${event.tool} in coordinator session ${event.sessionID}`);
        throw new Error(WAIT_REFUSAL);
      });

      await ctx.session.hook("context", (event) => {
        try {
          if (!loggedTools.has(event.sessionID)) {
            loggedTools.add(event.sessionID);
            const names = Object.keys(event.tools ?? {});
            const t3Tools = names.filter((name) => name.includes("t3_thread_"));
            // In OpenCode's code mode, MCP tools are reached through its `execute` tool, not listed.
            const shown = t3Tools.length ? t3Tools.join(", ") : names.includes("execute") ? "through code mode (execute)" : "none";
            log(`session ${event.sessionID}: T3 tools visible to the model: ${shown}`);
          }
          const reminder = sessions.get(event.sessionID)?.reminder;
          if (!reminder || !Array.isArray(event.system)) return;
          if (event.system.some((part) => part?.text === reminder)) return;
          event.system.push({ type: "text", text: reminder });
        } catch (error) {
          log(`context hook failed: ${error?.message ?? error}`);
        }
      });

      await ctx.session.hook("experimental.idle", async (event) => {
        try {
          const state = await sessionState(ctx, event.sessionID);
          if (!state.threadId) {
            if (state.threadId === undefined) log(`idle: session ${event.sessionID} still not matched to a T3 thread`);
            return;
          }
          // The hook runs again when the session's own subagent finishes; signal then.
          const waiting = (event.background ?? []).some((work) => work?.kind === "subagent" && work?.sessionID === event.sessionID);
          if (waiting) return;
          // turnStop checks the role itself; a known coordinator needs no T3 call.
          if (state.role === "coordinator") return;
          state.turn ??= `${Date.now()}`;
          log(`idle: thread ${state.threadId} message ${state.turn}: signalling if it is a worker`);
          await signal({ environment: forThread(state.threadId), connect, turnId: `${event.sessionID}:${state.turn}`, log });
        } catch (error) {
          log(`idle hook failed: ${error?.message ?? error}`);
        }
      });
    },
  };
}

export default createPlugin();
