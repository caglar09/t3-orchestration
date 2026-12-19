import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BEGIN, SERVER_NAME } from "../codex/setup.mjs";
import { codexUsage, DRIVERS, readAccounts, recommend, report } from "./accounts.mjs";

const account = (instanceId, sessionUsed, weeklyUsed) => ({
  instanceId,
  label: instanceId,
  session: { utilization: sessionUsed, resets_at: null },
  weekly: { utilization: weeklyUsed, resets_at: null },
});

test("the emptiest account that can still work is drained first", () => {
  assert.equal(recommend([account("full", 10, 2), account("almost-spent", 4, 94)]).instanceId, "almost-spent");
});

test("an account at its weekly or session limit, or unmeasured, is skipped", () => {
  assert.equal(recommend([account("spent", 0, 99), account("other", 0, 10)]).instanceId, "other");
  assert.equal(recommend([account("busy", 95, 50), account("other", 0, 10)]).instanceId, "other");
  assert.equal(recommend([{ instanceId: "unknown", error: "timeout" }]), null);
  assert.match(report([{ instanceId: "x", label: "X", error: "timeout" }], null), /keep the default instance/);
});

test("accounts are the enabled Claude instances of T3", async () => {
  const directory = await mkdtemp(join(tmpdir(), "t3o-"));
  const settingsPath = join(directory, "settings.json");
  await writeFile(settingsPath, JSON.stringify({ providerInstances: {
    personal: { driver: "claudeAgent", displayName: "Me", config: { homePath: "" } },
    work: { driver: "claudeAgent", config: { homePath: "~/.claude_work" } },
    off: { driver: "claudeAgent", enabled: false, config: {} },
    codex: { driver: "codex", config: {} },
  } }));
  const accounts = await readAccounts(settingsPath);
  assert.deepEqual(accounts.map((entry) => entry.instanceId), ["personal", "work"]);
  assert.equal(accounts[0].configDirectory, undefined);
  assert.match(accounts[1].configDirectory, /\/\.claude_work$/);
});

test("a Claude instance without --plugin-dir is reported and never recommended", async () => {
  const directory = await mkdtemp(join(tmpdir(), "t3o-"));
  const settingsPath = join(directory, "settings.json");
  const write = (instances) => writeFile(settingsPath, JSON.stringify({ providerInstances: instances }));
  await write({
    loaded: { driver: "claudeAgent", config: { launchArgs: "--plugin-dir /p" } },
    bare: { driver: "claudeAgent" },
  });
  const [loaded, bare] = await readAccounts(settingsPath, DRIVERS.claude, "/p");
  assert.equal(loaded.pluginMissing, undefined);
  assert.equal(bare.pluginMissing, true);
  const usage = (weekly) => ({ weekly: { utilization: weekly, resets_at: null } });
  const measured = [{ ...loaded, ...usage(10) }, { ...bare, ...usage(50) }];
  assert.equal(recommend(measured).instanceId, "loaded");
  assert.match(report(measured, recommend(measured)), /bare\):.*plugin not loaded/);

  await write({ only: { driver: "claudeAgent" } });
  const [only] = await readAccounts(settingsPath, DRIVERS.claude, "/p");
  assert.equal(only.pluginMissing, undefined);
});

test("a Codex account whose home has no hooks is never recommended", async () => {
  const directory = await mkdtemp(join(tmpdir(), "t3o-"));
  const hooked = join(directory, "hooked");
  const bare = join(directory, "bare");
  await mkdir(hooked);
  await writeFile(join(hooked, "config.toml"), `${BEGIN}\n`);
  await writeFile(join(hooked, "hooks.json"), `{"server": "${SERVER_NAME}"}`);
  const settingsPath = join(directory, "settings.json");
  await writeFile(settingsPath, JSON.stringify({ providerInstances: {
    codex: { driver: "codex", config: { homePath: hooked } },
    // Setup writes to homePath only, so that is what is checked, not the shadow home.
    shared: { driver: "codex", config: { homePath: hooked, shadowHomePath: join(directory, "shadow") } },
    codex_2: { driver: "codex", config: { homePath: bare } },
  } }));
  const accounts = await readAccounts(settingsPath, DRIVERS.codex);
  assert.deepEqual(accounts.map((entry) => entry.pluginMissing ?? false), [false, false, true]);
  assert.match(report(accounts, null, "Codex accounts:"), /codex_2\):.*plugin not loaded.*install codex/);
});

test("Codex accounts use the shadow home, else the Codex home", async () => {
  const directory = await mkdtemp(join(tmpdir(), "t3o-"));
  const settingsPath = join(directory, "settings.json");
  await writeFile(settingsPath, JSON.stringify({ providerInstances: {
    codex: { driver: "codex", config: {} },
    work: { driver: "codex", displayName: "Work", config: { homePath: "~/.codex", shadowHomePath: "~/.codex-t3/work" } },
    claude: { driver: "claudeAgent", config: {} },
  } }));
  const accounts = await readAccounts(settingsPath, DRIVERS.codex);
  assert.deepEqual(accounts.map((entry) => entry.instanceId), ["codex", "work"]);
  assert.equal(accounts[0].configDirectory, undefined);
  assert.equal(accounts[0].binaryPath, "codex");
  assert.match(accounts[1].configDirectory, /\/\.codex-t3\/work$/);
});

test("Codex rate limits map to session and weekly windows", () => {
  const usage = codexUsage({ rateLimits: {
    primary: { usedPercent: 12, resetsAt: 1764260000, windowDurationMins: 300 },
    secondary: { usedPercent: 24, resetsAt: 1764850000, windowDurationMins: 10080 },
  } });
  assert.equal(usage.session.utilization, 12);
  assert.equal(usage.weekly.utilization, 24);
  assert.match(usage.weekly.resets_at, /^2025-/);
  assert.deepEqual(codexUsage({ rateLimits: { primary: null, secondary: null } }), { session: null, weekly: null });
  assert.equal(recommend([{ instanceId: "x", ...codexUsage({ rateLimits: { primary: null, secondary: null } }) }]), null);
  assert.match(report([], null, "Codex accounts:"), /^Codex accounts:/);
});
