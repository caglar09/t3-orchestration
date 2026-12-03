import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
