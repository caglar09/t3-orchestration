#!/usr/bin/env node
/**
 * `t3o`: a tiny stdio MCP server that Codex starts for each thread. It exists only so that
 * Codex `mcp_tool` hooks can run t3-orchestration's logic with the thread's identity
 * (`T3CODE_THREAD_ID`, set by T3 Code for each thread). It has no dependency.
 *
 * Tools (hook endpoints, not meant for the model):
 * - `prompt_context` — UserPromptSubmit: injects the coordinator or worker reminder.
 * - `turn_stop` — Stop: a worker's finished turn queues `[T3O_SIGNAL_V1]` to its coordinator.
 */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import { promptContext, turnStop } from "./hooks.mjs";

const SERVER_INFO = { name: "t3o", version: "0.2.0" };
const HOOK_ONLY = "Internal t3-orchestration hook endpoint. Codex calls it itself; never call it.";

export const TOOLS = [
  {
    name: "prompt_context",
    description: HOOK_ONLY,
    inputSchema: { type: "object", properties: { turn_id: { type: "string" } }, additionalProperties: true },
    annotations: { readOnlyHint: true },
  },
  {
    name: "turn_stop",
    description: HOOK_ONLY,
    inputSchema: { type: "object", properties: { turn_id: { type: "string" } }, additionalProperties: true },
  },
];

const text = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

// Codex attaches call and item ids to the model's own tool calls, not to hook calls; a model
// that calls a hook endpoint gets nothing.
function calledByModel(meta) {
  return Boolean(meta && (meta.callId || meta.itemId));
}

export async function handle(message, dependencies = {}) {
  const { id, method, params } = message ?? {};
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const args = params?.arguments ?? {};
      if (calledByModel(params?._meta)) {
        return reply({ ...text({ continue: true }), isError: true });
      }
      if (params?.name === "prompt_context") return reply(text(await promptContext(dependencies)));
      if (params?.name === "turn_stop") {
        return reply(text(await turnStop({ ...dependencies, turnId: typeof args.turn_id === "string" ? args.turn_id : undefined })));
      }
      return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool ${params?.name}` } };
    }
    default:
      if (id === undefined) return null; // notification
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

function main() {
  const log = (line) => process.stderr.write(`[t3o] ${line}\n`);
  const lines = createInterface({ input: process.stdin });
  lines.on("line", async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const response = await handle(message, { log }).catch((error) => ({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    }));
    if (response && message.id !== undefined) process.stdout.write(`${JSON.stringify(response)}\n`);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
