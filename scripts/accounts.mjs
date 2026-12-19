#!/usr/bin/env node
/**
 * Prints the plan usage of every Claude and Codex account configured in T3 Code and recommends,
 * per provider, the instance to launch the next worker on. The coordinator runs it before
 * `t3_thread_launch`; it sends no prompt and consumes no usage.
 *
 *   node scripts/accounts.mjs            # Claude and Codex
 *   node scripts/accounts.mjs claude     # or: codex
 *
 * Claude accounts are the enabled `claudeAgent` instances of T3's settings: each `homePath` is a
 * separate CLAUDE_CONFIG_DIR, so a separate login. Usage relies on the Claude Agent SDK's
 * experimental usage API (the one T3 itself uses).
 *
 * Codex accounts are the enabled `codex` instances: each login lives in its `shadowHomePath`, or
 * else its `homePath` (CODEX_HOME). Usage comes from `codex app-server`'s
 * `account/rateLimits/read` (5-hour and weekly windows), without starting a thread.
 *
 * When some accounts of a provider have the plugin (Claude: `--plugin-dir` in the instance;
 * Codex: hooks in its `homePath`, where setup writes them) and others do not, the others are
 * reported and never recommended: a worker there would send no signal.
 *
 * If a probe fails, the account is reported as unknown and the coordinator falls back to its
 * default instance.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { hasPluginDir } from "../cli/claude-settings.mjs";
import { codexHooked, defaultCodexHome } from "../codex/setup.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const SETTINGS_PATH = resolve(homedir(), ".t3/userdata/settings.json");
const PROBE_TIMEOUT_MS = 15_000;
// Above these utilizations an account is kept in reserve: a worker could stop mid-task.
const SESSION_LIMIT_PERCENT = 90;
const WEEKLY_LIMIT_PERCENT = 97;

export const DRIVERS = { claude: "claudeAgent", codex: "codex" };

export async function readAccounts(settingsPath = SETTINGS_PATH, driver = DRIVERS.claude, pluginRoot = PLUGIN_ROOT) {
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  const instances = Object.entries(settings.providerInstances ?? {})
    .filter(([, instance]) => instance.driver === driver && instance.enabled !== false);
  const loaded = await Promise.all(instances.map(([, instance]) => driver === DRIVERS.codex
    ? codexHooked(configDirectoryOf(instance.config?.homePath) ?? defaultCodexHome(process.env))
    : hasPluginDir(instance.config?.launchArgs, pluginRoot)));
  // Loaded nowhere means not set up this way (or not at all): nothing to tell the accounts apart.
  const someLoaded = loaded.some(Boolean);
  return instances.map(([instanceId, instance], index) => ({
      instanceId,
      driver,
      label: instance.displayName ?? instanceId,
      configDirectory: driver === DRIVERS.codex
        ? configDirectoryOf(instance.config?.shadowHomePath) ?? configDirectoryOf(instance.config?.homePath)
        : configDirectoryOf(instance.config?.homePath),
      ...(driver === DRIVERS.codex ? { binaryPath: instance.config?.binaryPath?.trim() || "codex" } : {}),
      ...(someLoaded && !loaded[index] ? { pluginMissing: true } : {}),
    }));
}

function configDirectoryOf(homePath) {
  const trimmed = typeof homePath === "string" ? homePath.trim() : "";
  if (!trimmed) return undefined;
  return resolve(trimmed.replace(/^~(?=$|\/)/, homedir()));
}

async function probeUsage(account) {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const environment = { ...process.env };
  // Subscription accounts only: an API key would hide the plan limits.
  delete environment.ANTHROPIC_API_KEY;
  if (account.configDirectory) environment.CLAUDE_CONFIG_DIR = account.configDirectory;
  else delete environment.CLAUDE_CONFIG_DIR;

  const abort = new AbortController();
  // A prompt that never yields lets the SDK initialise without sending any request.
  const idlePrompt = (async function* () {
    await new Promise((done) => abort.signal.addEventListener("abort", done));
  })();
  const session = query({
    prompt: idlePrompt,
    options: { abortController: abort, env: environment, cwd: homedir(), settingSources: [], mcpServers: {}, strictMcpConfig: true },
  });
  const timeout = new Promise((_, fail) => setTimeout(() => fail(new Error("timeout")), PROBE_TIMEOUT_MS).unref());
  try {
    const usage = await Promise.race([
      session.initializationResult()
        .then(() => session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })),
      timeout,
    ]);
    return {
      session: usage.rate_limits?.five_hour ?? null,
      weekly: usage.rate_limits?.seven_day ?? null,
    };
  } finally {
    abort.abort();
  }
}

/** Converts a Codex rate-limit window to the shape the Claude probe returns. */
export function codexWindow(window) {
  if (!window || typeof window.usedPercent !== "number") return null;
  return {
    utilization: window.usedPercent,
    resets_at: typeof window.resetsAt === "number" ? new Date(window.resetsAt * 1000).toISOString() : null,
  };
}

export function codexUsage(result) {
  const limits = result?.rateLimits ?? result?.rateLimitsByLimitId?.codex ?? null;
  return { session: codexWindow(limits?.primary), weekly: codexWindow(limits?.secondary) };
}

/** Asks a short-lived `codex app-server` for the account's rate limits; sends no prompt. */
async function probeCodexUsage(account) {
  const environment = { ...process.env };
  // Subscription accounts only: an API key has no plan windows.
  delete environment.OPENAI_API_KEY;
  if (account.configDirectory) environment.CODEX_HOME = account.configDirectory;
  const child = spawn(account.binaryPath ?? "codex", ["app-server"], { env: environment, cwd: homedir(), stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => {});
  const pending = new Map();
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) waiter.fail(new Error(message.error.message ?? "app-server error"));
      else waiter.done(message.result);
    }
  });
  const exited = new Promise((_, fail) => {
    child.on("error", fail);
    child.on("exit", (code) => fail(new Error(`codex app-server exited (${code})`)));
  });
  let nextId = 1;
  const request = (method, params) => new Promise((done, fail) => {
    const id = nextId++;
    pending.set(id, { done, fail });
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  const timeout = new Promise((_, fail) => setTimeout(() => fail(new Error("timeout")), PROBE_TIMEOUT_MS).unref());
  // Both reject after the race is settled too (the child is killed below); that is expected.
  exited.catch(() => {});
  timeout.catch(() => {});
  try {
    return await Promise.race([
      (async () => {
        await request("initialize", { clientInfo: { name: "t3_orchestration_accounts", title: "t3-orchestration", version: "0.2.0" } });
        child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
        return codexUsage(await request("account/rateLimits/read", {}));
      })(),
      exited,
      timeout,
    ]);
  } finally {
    child.kill();
  }
}

/**
 * Drains the emptiest usable account first and keeps the fullest in reserve, so quota left on a
 * nearly spent account is used before its reset instead of being lost.
 */
export function recommend(accounts) {
  const usable = accounts.filter((account) =>
    !account.pluginMissing &&
    account.weekly?.utilization != null &&
    account.weekly.utilization < WEEKLY_LIMIT_PERCENT &&
    (account.session?.utilization ?? 0) < SESSION_LIMIT_PERCENT);
  usable.sort((first, second) => second.weekly.utilization - first.weekly.utilization);
  return usable[0] ?? null;
}

function formatWindow(window) {
  if (window?.utilization == null) return "unknown";
  const reset = window.resets_at ? `, resets ${window.resets_at.slice(0, 16).replace("T", " ")} UTC` : "";
  return `${Math.round(window.utilization)}% used${reset}`;
}

function installCommand(account) {
  const provider = account.driver === DRIVERS.codex ? "codex" : "claude";
  return `node "${PLUGIN_ROOT}/bin/t3o.mjs" install ${provider}`;
}

export function report(accounts, choice, heading = "Claude accounts:") {
  const lines = accounts.map((account) =>
    `- ${account.label} (${account.instanceId}): session ${formatWindow(account.session)}; ` +
    `week ${formatWindow(account.weekly)}${account.error ? `; usage unavailable (${account.error})` : ""}` +
    `${account.pluginMissing ? `; plugin not loaded, workers there send no signal (run \`${installCommand(account)}\`)` : ""}`);
  const verdict = choice
    ? `Launch on instanceId "${choice.instanceId}" (${choice.label}): the emptiest account that can still work.`
    : "No account is clearly usable: keep the default instance and tell the user.";
  return [heading, ...lines, verdict].join("\n");
}

async function section(name) {
  const heading = `${name === "codex" ? "Codex" : "Claude"} accounts:`;
  try {
    const accounts = await readAccounts(SETTINGS_PATH, DRIVERS[name]);
    if (accounts.length === 0) return `${heading} none configured in T3.`;
    const probe = name === "codex" ? probeCodexUsage : probeUsage;
    const measured = await Promise.all(accounts.map(async (account) => {
      try {
        return { ...account, ...(await probe(account)) };
      } catch (error) {
        return { ...account, error: error instanceof Error ? error.message : String(error) };
      }
    }));
    return report(measured, recommend(measured), heading);
  } catch (error) {
    return `${heading} usage unavailable (${error.message}). Keep the default instance.`;
  }
}

async function main() {
  const requested = process.argv[2];
  const names = requested && DRIVERS[requested] ? [requested] : Object.keys(DRIVERS);
  const sections = await Promise.all(names.map(section));
  console.log(sections.join("\n\n"));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
