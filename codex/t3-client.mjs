/**
 * Minimal client for T3 Code's own MCP endpoint (`<origin>/mcp`, Streamable HTTP), used by the
 * Codex side of t3-orchestration. A Codex hook cannot use the thread's own `t3-code` connection
 * for logic, so the `t3o` server talks to T3 with a local MCP-client token that setup issued
 * once with `t3 auth session issue --subject mcp-client` (the same kind of session T3's own
 * `t3 thread` CLI uses). The token and the server origin are read on every call, so a restarted
 * T3 (new port) or a re-issued token needs no restart of Codex.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const PROTOCOL_VERSION = "2025-06-18";

export function t3Home(environment = process.env) {
  return environment.T3CODE_HOME?.trim() || join(homedir(), ".t3");
}

export function tokenPath(environment = process.env) {
  return join(environment.T3O_HOME?.trim() || join(homedir(), ".t3-orchestration"), "t3-token");
}

/** The origin T3 records for the running server, as `t3 thread` reads it. */
export async function readEndpoint(environment = process.env) {
  if (environment.T3O_T3_ENDPOINT) return environment.T3O_T3_ENDPOINT;
  const state = JSON.parse(await readFile(join(t3Home(environment), "userdata", "server-runtime.json"), "utf8"));
  if (typeof state.origin !== "string" || !state.origin) throw new Error("T3 Code is not running.");
  return new URL("/mcp", state.origin).href;
}

export async function readToken(environment = process.env) {
  const token = (await readFile(tokenPath(environment), "utf8")).trim();
  if (!token) throw new Error("No T3 token: run the Codex setup again.");
  return token;
}

/** Splits a JSON or `text/event-stream` body into JSON-RPC messages. */
export function parsePayloads(contentType, body) {
  if (!body.trim()) return [];
  if (!(contentType ?? "").includes("text/event-stream")) {
    const parsed = JSON.parse(body);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  const messages = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data.trim()) messages.push(JSON.parse(data));
  }
  return messages.flatMap((message) => (Array.isArray(message) ? message : [message]));
}

/**
 * Opens one MCP session, runs `work(call)`, then ends the session. `call(tool, args)` returns
 * the tool's data (structuredContent, or its JSON text) and throws on a refused call.
 */
export async function withT3({ endpoint, token, fetchImpl = fetch, timeoutMs = 5000 }, work) {
  let sessionId = null;
  let protocolVersion = null;
  let nextId = 0;
  const signal = AbortSignal.timeout(timeoutMs);
  const headers = () => ({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
  });
  const send = async (message) => {
    const response = await fetchImpl(endpoint, { method: "POST", headers: headers(), body: JSON.stringify(message), signal });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    const body = await response.text();
    if (!response.ok) throw new Error(`T3 MCP answered HTTP ${response.status}.`);
    return parsePayloads(response.headers.get("content-type"), body);
  };
  const request = async (method, params) => {
    const id = `t3o-${nextId++}`;
    const replies = await send({ jsonrpc: "2.0", id, method, params });
    const reply = replies.find((entry) => entry?.id === id);
    if (!reply || reply.error) throw new Error(`T3 MCP ${method} failed${reply?.error ? `: ${reply.error.message}` : "."}`);
    return reply.result;
  };

  try {
    const init = await request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "t3-orchestration", version: "0.2.0" },
    });
    protocolVersion = init?.protocolVersion ?? PROTOCOL_VERSION;
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return await work(async (tool, args) => toolData(await request("tools/call", { name: tool, arguments: args })));
  } finally {
    if (sessionId) {
      await fetchImpl(endpoint, { method: "DELETE", headers: headers() }).catch(() => {});
    }
  }
}

export function toolData(result) {
  if (!result || result.isError) {
    const detail = result?.content?.find((item) => item.type === "text")?.text;
    throw new Error(`T3 call refused or unavailable${detail ? `: ${detail.slice(0, 300)}` : "."}`);
  }
  if (result.structuredContent) return result.structuredContent;
  const block = result.content?.find((item) => item.type === "text");
  if (!block) throw new Error("T3 response without data.");
  return JSON.parse(block.text);
}
