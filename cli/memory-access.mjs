/**
 * The memory thread's permission level (T3's "runtime mode") and how init starts the thread with it.
 *
 * T3 has four: approval-required ("Supervised"), auto-accept-edits, auto and full-access. A memory
 * pass runs unattended, so a permission prompt stops it. The CLI's own MCP token has no
 * runtime-mode ceiling, and T3 caps such a caller at approval-required, so `t3_thread_launch`
 * through it cannot give more. A higher level goes through `t3 thread start`, which acts as the
 * machine's owner. Where that command has no `--runtime-mode`, the thread gets the project's
 * default level: that is used for full access only, so a lower choice is never widened.
 */
import { t3Binary } from "../codex/hooks.mjs";
import { UsageError } from "./errors.mjs";
import { threadOf } from "./t3.mjs";

export const FULL_ACCESS = "full-access";
export const SUPERVISED = "approval-required";

export const ACCESS_LEVELS = [
  { value: FULL_ACCESS, label: "Full access", hint: "runs commands and edits files without asking" },
  { value: "auto", label: "Auto", hint: "T3's Auto mode" },
  { value: "auto-accept-edits", label: "Auto-accept edits", hint: "edits without asking, asks before other actions" },
  { value: SUPERVISED, label: "Supervised", hint: "asks first; passes stop at each prompt" },
];

export const accessLabel = (value) => ACCESS_LEVELS.find((level) => level.value === value)?.label ?? value;

/** The level named by `--memory-access` ("supervised" is T3's label for approval-required). */
export function accessFromFlag(flag) {
  const value = flag === "supervised" ? SUPERVISED : flag;
  if (ACCESS_LEVELS.some((level) => level.value === value)) return value;
  throw new UsageError(`--memory-access takes full-access, auto, auto-accept-edits or approval-required (supervised): ${flag}`);
}

const TITLE = "Memory";
const START_FLAGS = ["--provider", "--model", "--title", "--json"];
const CLI_TIMEOUT_MS = 60_000;

const idOf = (thread) => thread?.threadId ?? thread?.id ?? null;
const firstLine = (text) => String(text ?? "").trim().split("\n")[0].slice(0, 200);

/** The thread in `t3 thread start --json` output, whole or as one of its lines. */
function parsed(stdout) {
  for (const text of [stdout, ...String(stdout).split("\n").reverse()]) {
    try {
      const thread = threadOf(JSON.parse(text));
      if (thread.threadId) return thread;
    } catch {
      // not JSON
    }
  }
  return { threadId: null, link: null };
}

async function projectThreads(context, projectId) {
  const data = await context.t3((call) => call("t3_thread_list", { projectId, limit: 50 })).catch(() => null);
  return Array.isArray(data?.threads) ? data.threads : Array.isArray(data) ? data : [];
}

/** The level T3 records on the thread, or null when it cannot be read. */
async function modeOf(context, threadId) {
  const data = await context.t3((call) => call("t3_thread_read", { threadId })).catch(() => null);
  return data?.thread?.runtimeMode ?? data?.runtimeMode ?? null;
}

/**
 * Starts the memory thread with `access`. Returns `{ threadId, link, mode, reason, error }`:
 * `mode` is the level the thread has (null when unknown), `reason` why it is not the chosen one,
 * `error` a failure reported after the thread was created. Throws when no thread could be created.
 */
export async function startMemoryThread(context, { projectId, cwd, message, instanceId, model, access }) {
  const supervised = async (reason) => {
    const result = await context.t3((call) =>
      call("t3_thread_launch", { projectId, title: TITLE, message, modelSelection: { instanceId, model }, runtimeMode: SUPERVISED }),
    );
    return { ...threadOf(result), mode: SUPERVISED, reason, error: null };
  };
  if (access === SUPERVISED) return supervised(null);

  const binary = await t3Binary(context.env);
  const t3 = (args) => context.run(binary, args, { cwd, env: context.env, timeout: CLI_TIMEOUT_MS });
  const help = await t3(["thread", "start", "--help"]);
  const usage = help.code === 0 ? `${help.stdout}\n${help.stderr}` : "";
  if (!START_FLAGS.every((flag) => usage.includes(flag))) return supervised("this `t3` has no usable `thread start`");
  const withMode = usage.includes("--runtime-mode");
  if (!withMode && access !== FULL_ACCESS) return supervised("`t3 thread start` cannot set this level");

  const before = new Set((await projectThreads(context, projectId)).map(idOf));
  const result = await t3([
    "thread", "start", ".", message,
    "--title", TITLE, "--provider", instanceId, "--model", model, "--json",
    ...(withMode ? ["--runtime-mode", access] : []),
  ]);
  const error = result.code === 0 ? null : firstLine(result.stderr || result.stdout) || `exit ${result.code}`;
  let thread = parsed(result.stdout);
  if (!thread.threadId) {
    // It may have created the thread all the same: look before starting another one.
    const created = (await projectThreads(context, projectId)).find((item) => item?.title === TITLE && !before.has(idOf(item)));
    if (created) thread = { threadId: idOf(created), link: created.link ?? null };
  }
  if (!thread.threadId) {
    if (error) return supervised(`t3 thread start failed: ${error}`);
    return { threadId: null, link: null, mode: null, reason: null, error: "it printed no thread id" };
  }
  return { ...thread, mode: await modeOf(context, thread.threadId), reason: null, error };
}
