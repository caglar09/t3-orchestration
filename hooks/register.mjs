const T3_SERVER = "t3-code";
// Waits on the mods API have no time limit, so a T3 server that stops answering would hold
// the prompt; past this delay the plugin gives up and the prompt goes on.
const T3_TIMEOUT_MS = 5000;
const CONFIG_DIRECTORY = ".t3-orchestration";
// The name becomes a path segment of the reminder files.
const PROJECT_NAME = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Classifies a thread from T3's native creation metadata, never from a title, directory or
 * prompt. Returns `{ project, role }` for a configured coordinator or one of its workers.
 */
export function scopeFor(page, projects) {
  const thread = page?.thread;
  if (!thread || thread.archived || thread.parentThreadId) return null;

  for (const project of projects) {
    const excludedIds = new Set([...(project.excludedThreadIds ?? []), project.memoryThreadId]);
    if (excludedIds.has(thread.threadId)) return null;
    if (thread.threadId === project.coordinatorThreadId) return { project, role: "coordinator" };
    if (thread.projectId === project.projectId && isCreatedBy(page, project.coordinatorThreadId)) {
      return { project, role: "worker" };
    }
  }
  return null;
}

// Only the thread's own first message counts: a later message from the coordinator in a
// manual thread must not turn that thread into a worker.
function isCreatedBy(page, coordinatorThreadId) {
  const thread = page.thread;
  const initialMessage = page.items?.[0];
  return thread.createdBy === "agent" &&
    thread.creationSource === "mcp" &&
    initialMessage?.position === 0 &&
    initialMessage.visibility === "local" &&
    initialMessage.sourceThreadId === thread.threadId &&
    initialMessage.type === "user_message" &&
    initialMessage.createdBy === "agent" &&
    initialMessage.creationSource === "mcp" &&
    initialMessage.senderThreadId === coordinatorThreadId;
}

function resultData(result) {
  if (result.isError) throw new Error("T3 call refused or unavailable.");
  if (result.structuredContent) return result.structuredContent;
  const block = result.content?.find((item) => item.type === "text");
  if (!block) throw new Error("T3 response without data.");
  return JSON.parse(block.text);
}

// An incomplete entry is ignored: an empty coordinator id could match a thread with no sender.
export function isValidProject(project) {
  return PROJECT_NAME.test(project?.name ?? "") &&
    isNonEmptyString(project.projectId) &&
    isNonEmptyString(project.coordinatorThreadId);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function callT3($, tool, args) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = $.clock.after(T3_TIMEOUT_MS, () => reject(new Error(`${tool} timed out.`)));
  });
  const cancelTimer = () => Promise.resolve(timer).then((started) => started?.cancel?.());
  return Promise.race([$.mcp.call(T3_SERVER, tool, args), timeout]).finally(cancelTimer);
}

async function configDirectory($) {
  const home = await $.env.get("HOME");
  if (!home) throw new Error("HOME is not set.");
  return `${home}/${CONFIG_DIRECTORY}`;
}

async function currentScope($) {
  const directory = await configDirectory($);
  // Without a config the plugin stays silent, so an unconfigured session logs nothing.
  if (!(await $.fs.exists(`${directory}/config.json`))) return null;
  const config = JSON.parse(await $.fs.read(`${directory}/config.json`));
  const projects = (Array.isArray(config.projects) ? config.projects : []).filter(isValidProject);
  if (projects.length === 0) return null;

  const configuration = resultData(await callT3($, "t3_thread_configure", {}));
  if (typeof configuration.threadId !== "string") return null;
  // Newer T3 builds return the NEWEST item for `limit: 1`; the creation check needs the thread's
  // first message (position 0), so ask for the items before position 1. Older builds that reject
  // `beforePosition` fall back to the plain call, which returned the first item there.
  const readArgs = { threadId: configuration.threadId, limit: 1, maxCharsPerItem: 1, runLimit: 1 };
  let page;
  try {
    page = resultData(await callT3($, "t3_thread_read", { ...readArgs, beforePosition: 1 }));
  } catch {
    page = resultData(await callT3($, "t3_thread_read", readArgs));
  }
  if (page.thread?.threadId !== configuration.threadId) return null;

  const scope = scopeFor(page, projects);
  return scope ? { ...scope, directory, threadId: configuration.threadId, title: page.thread.title } : null;
}

/**
 * The line added to the coordinator's reminder while rule or decision candidates wait for the
 * user (scripts/rules.py). Counts pending candidates not asked about yet; returns null for none,
 * or for a queue it cannot read, so a broken file never changes the reminder.
 */
export function pendingRulesLine(queueText) {
  let queue;
  try {
    queue = JSON.parse(queueText);
  } catch {
    return null;
  }
  if (!Array.isArray(queue?.candidates)) return null;
  const count = queue.candidates.filter((candidate) => candidate?.status === "pending" && !candidate.askedAt).length;
  if (count === 0) return null;
  return `[T3O_RULES_PENDING] ${count} rule or decision candidate${count === 1 ? "" : "s"} wait for the user's answer. ` +
    `Ask about them once, at the end of your reply (see "Project rules and decisions").`;
}

async function withPendingRules($, scope, context) {
  if (scope.role !== "coordinator") return context;
  try {
    const path = `${scope.directory}/projects/${scope.project.name}/rule-candidates.json`;
    if (!(await $.fs.exists(path))) return context;
    const line = pendingRulesLine(await $.fs.read(path));
    return line ? `${context}\n\n${line}` : context;
  } catch {
    return context;
  }
}

/** Short on purpose: it is read by the user in T3's queue and the coordinator's rules live in its reminder. */
export function signalMessage(threadId, title) {
  const name = displayTitle(title) ?? "Worker thread";
  return `✅ "${name}" finished a turn · [open](t3-thread://v1/${threadId}) [T3O_SIGNAL_V1]`;
}

function displayTitle(title) {
  if (typeof title !== "string") return null;
  const singleLine = title.replace(/\s+/g, " ").trim();
  if (!singleLine) return null;
  return singleLine.length > 60 ? `${singleLine.slice(0, 59)}…` : singleLine;
}

// Numbers the signals of this process, so that each Stop, including the final answer of a
// continuation, gets its own request id.
let signalSequence = 0;

export function register(on) {
  on("prompt.submit", async ($, event, next) => {
    let context;
    try {
      const scope = await currentScope($);
      if (scope) {
        context = await $.fs.read(`${scope.directory}/projects/${scope.project.name}/${scope.role}.md`);
        context = await withPendingRules($, scope, context);
      }
    } catch {
      // A missing config or T3 connection must not affect an unrelated session or block a prompt.
      context = undefined;
    }
    return next(context ? { ...event, context: [...(event.context ?? []), context] } : event);
  });

  // T3 refuses MCP calls once a thread's run has ended (`parent_not_active`), which is already
  // the case at `turn.complete`. `Stop` fires while the run is still active, only for the main
  // conversation's completed answers: interruptions do not fire it and subagents fire SubagentStop.
  on("classic.Stop", async ($, event, next) => {
    if (event.agent_id) return next(event);
    let scope;
    try {
      scope = await currentScope($);
    } catch {
      // Unknown role: stay silent, as in any thread the plugin does not recognise.
      return next(event);
    }
    if (scope?.role !== "worker") return next(event);

    signalSequence += 1;
    try {
      resultData(await callT3($, "t3_thread_send", {
        threadId: scope.project.coordinatorThreadId,
        // Queue mode keeps an active coordinator turn intact.
        mode: "queue",
        clientRequestId: `t3o-signal:${scope.threadId}:${event.prompt_id ?? event.session_id}:${signalSequence}`,
        message: signalMessage(scope.threadId, scope.title),
      }));
    } catch {
      await $.ui.log("Automatic T3 signal unavailable; no delivery confirmed.");
    }
    return next(event);
  });
}
