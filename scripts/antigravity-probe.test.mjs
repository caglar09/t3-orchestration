import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { EVENTS, HOOK_NAME, environmentRecord, parseStdin, probeEntry, withProbe, withoutProbe } from "./antigravity-probe.mjs";

const script = fileURLToPath(new URL("./antigravity-probe.mjs", import.meta.url));

test("the probe entry has one command handler per event, in Antigravity's format", () => {
  const entry = probeEntry("/usr/bin/node", "/a b/probe.mjs");
  assert.deepEqual(Object.keys(entry), EVENTS);
  assert.deepEqual(entry.Stop, [{ type: "command", command: '"/usr/bin/node" "/a b/probe.mjs" hook Stop', timeout: 5 }]);
});

test("adding and removing the probe keeps the user's other hooks", () => {
  const mine = { "my-linter": { PostToolUse: [] } };
  const added = withProbe(mine, { Stop: [] });
  assert.deepEqual(Object.keys(added), ["my-linter", HOOK_NAME]);
  assert.deepEqual(withoutProbe(added), mine);
  assert.equal(withoutProbe(mine), null);
  assert.deepEqual(Object.keys(withProbe(null, {})), [HOOK_NAME]);
});

test("secret values are never recorded, T3 and ACP values are", () => {
  const record = environmentRecord({ T3CODE_THREAD_ID: "t1", T3_AUTH_TOKEN: "s", GEMINI_API_KEY: "k", PATH: "/bin" });
  assert.deepEqual(record.values, { T3CODE_THREAD_ID: "t1" });
  assert.deepEqual(record.names, ["GEMINI_API_KEY", "PATH", "T3CODE_THREAD_ID", "T3_AUTH_TOKEN"]);
});

test("stdin is parsed, kept raw when it is not JSON, and null when empty", () => {
  assert.deepEqual(parseStdin('{"conversationId":"c"}'), { conversationId: "c" });
  assert.deepEqual(parseStdin("oops"), { unparsed: "oops" });
  assert.equal(parseStdin("  "), null);
});

test("install, hook and uninstall work end to end in a throwaway HOME", async () => {
  const home = await mkdtemp(join(tmpdir(), "t3o-probe-"));
  const env = { ...process.env, HOME: home, T3O_HOME: "" };
  await mkdir(join(home, ".gemini", "config"), { recursive: true });
  await writeFile(join(home, ".gemini", "config", "hooks.json"), '{"mine":{"Stop":[]}}');

  execFileSync(process.execPath, [script, "install"], { env });
  const installed = JSON.parse(await readFile(join(home, ".gemini", "config", "hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(installed), ["mine", HOOK_NAME]);

  const out = execFileSync(process.execPath, [script, "hook", "Stop"], {
    env: { ...env, T3CODE_THREAD_ID: "thread-9" },
    input: '{"conversationId":"conv-1","terminationReason":"model_stop","fullyIdle":true}',
    encoding: "utf8",
  });
  assert.equal(out, "{}\n");
  const [line] = (await readFile(join(home, ".t3-orchestration", "antigravity-probe.jsonl"), "utf8")).trim().split("\n");
  const record = JSON.parse(line);
  assert.equal(record.event, "Stop");
  assert.equal(record.stdin.conversationId, "conv-1");
  assert.equal(record.env.values.T3CODE_THREAD_ID, "thread-9");

  execFileSync(process.execPath, [script, "uninstall"], { env });
  assert.deepEqual(JSON.parse(await readFile(join(home, ".gemini", "config", "hooks.json"), "utf8")), { mine: { Stop: [] } });
});
