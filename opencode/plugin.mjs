/**
 * OpenCode counterpart of hooks/register.mjs and codex/hooks.mjs: the same role detection, the
 * same reminders and the same end-of-turn signal, for OpenCode threads inside T3 Code.
 *
 * T3 runs one `opencode acp` process per thread and sets in its environment `T3CODE_THREAD_ID`
 * and the thread's own T3 connection (`T3_ACP_MCP_ENDPOINT`, `T3_ACP_MCP_AUTHORIZATION`). This
 * plugin, loaded by OpenCode V2 from its `plugins` config (see opencode/setup.mjs), maps:
 *
 * | Claude Code     | OpenCode V2                                                           |
 * | :-------------- | :-------------------------------------------------------------------- |
 * | prompt.submit   | `session.hook("prompt")` resolves the role, `context` adds the reminder |
 * | Stop            | `session.hook("experimental.idle")`: before idle, not on interrupt/failure |
 *
 * Everything fails open: a session hook that throws would fail OpenCode's execution, so every
 * hook catches. Diagnostics go to `~/.t3-orchestration/opencode.log` (the probe of README).
 */
import { appendFile } from "node:fs/promises";
import { join } from "node:path";

import { configDirectory, defaultConnect, promptContext, turnStop } from "../codex/hooks.mjs";
import { withT3 } from "../codex/t3-client.mjs";

const PLUGIN_ID = "t3-orchestration";

/** The thread's own T3 connection when T3 gave one, else the token setup issued for Codex. */
export async function connectFor(environment = process.env) {
  const endpoint = environment.T3_ACP_MCP_ENDPOINT?.trim();
  const authorization = environment.T3_ACP_MCP_AUTHORIZATION?.trim();
  if (endpoint && authorization) {
    const token = authorization.replace(/^Bearer\s+/i, "");
    return (work) => withT3({ endpoint, token }, work);
  }
  return defaultConnect(environment);
}

export function createPlugin({ environment = process.env, connect = connectFor, signal = turnStop, context = promptContext, now = () => new Date() } = {}) {
  const logPath = join(configDirectory(environment), "opencode.log");
  const log = (line) => appendFile(logPath, `${now().toISOString()} ${line}\n`).catch(() => {});

  // sessionID → { root, reminder, turn }. `turn` counts user prompts, so that every idle of one
  // turn (it runs again when a subagent of the session finishes) shares one request id.
  const sessions = new Map();
  let toolsLogged = false;

  async function sessionState(ctx, sessionID) {
    let state = sessions.get(sessionID);
    if (state) return state;
    let root = true;
    try {
      const session = await ctx.session.get({ sessionID });
      root = !(session?.parentID ?? session?.data?.parentID);
    } catch (error) {
      log(`session.get failed for ${sessionID}; treated as the thread's session: ${error?.message ?? error}`);
    }
    state = { root, reminder: null, turn: 0 };
    sessions.set(sessionID, state);
    return state;
  }

  return {
    id: PLUGIN_ID,
    setup: async (ctx) => {
      const threadId = environment.T3CODE_THREAD_ID?.trim();
      log(`loaded: thread=${threadId || "none"} ownConnection=${Boolean(environment.T3_ACP_MCP_ENDPOINT)} opencode=${ctx.app?.version ?? "?"}`);
      // Outside T3, or in a thread T3 did not mark, the plugin registers nothing.
      if (!threadId) return;

      await ctx.session.hook("prompt", async (event) => {
        try {
          const state = await sessionState(ctx, event.sessionID);
          if (!state.root) return;
          state.turn += 1;
          const output = await context({ environment, connect });
          state.reminder = output?.hookSpecificOutput?.additionalContext ?? null;
          if (state.reminder && state.turn === 1) log(`role reminder active for ${event.sessionID}`);
        } catch (error) {
          log(`prompt hook failed: ${error?.message ?? error}`);
        }
      });

      await ctx.session.hook("context", (event) => {
        try {
          if (!toolsLogged) {
            toolsLogged = true;
            const t3Tools = Object.keys(event.tools ?? {}).filter((name) => name.includes("t3_"));
            log(`T3 tools visible to the model: ${t3Tools.length ? t3Tools.join(", ") : "none"}`);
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
          if (!state.root) return;
          // The hook runs again when the session's own subagent finishes; signal then.
          const waiting = (event.background ?? []).some((work) => work?.kind === "subagent" && work?.sessionID === event.sessionID);
          if (waiting) return;
          log(`idle: ${event.sessionID} turn ${state.turn}`);
          await signal({ environment, connect, turnId: `${event.sessionID}:${state.turn}`, log });
        } catch (error) {
          log(`idle hook failed: ${error?.message ?? error}`);
        }
      });
    },
  };
}

export default createPlugin();

