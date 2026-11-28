import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { JsonRpcMessage } from "../src/cassette.ts";
import { onLines } from "../src/lines.ts";

export const SERVER = fileURLToPath(new URL("./fixtures/server.mjs", import.meta.url));
export const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

export const INIT: JsonRpcMessage = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: { sampling: {} }, clientInfo: { name: "t", version: "1" } },
};
export const INITIALIZED: JsonRpcMessage = { jsonrpc: "2.0", method: "notifications/initialized" };

let nextId = 1000;
export function call(name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>): JsonRpcMessage {
  return { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } };
}

export async function tempPath(name = "session.json"): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "mcptape-")), name);
}

export interface Transcript {
  /** Every message the peer sent, in order. */
  received: JsonRpcMessage[];
  /** The response to each request sent, in request order. */
  responses: JsonRpcMessage[];
}

/**
 * Act as an MCP client against a stdio peer: send each message, wait for the
 * response to each request, and answer server requests with `onServerRequest`.
 */
export async function drive(
  start: (input: PassThrough, output: PassThrough) => Promise<unknown>,
  messages: JsonRpcMessage[],
  onServerRequest: (m: JsonRpcMessage) => unknown = () => ({}),
): Promise<Transcript> {
  const input = new PassThrough();
  const output = new PassThrough();
  const received: JsonRpcMessage[] = [];
  const byId = new Map<string, JsonRpcMessage>();
  let wake: (() => void) | undefined;
  onLines(output, (line) => {
    const m = JSON.parse(line) as JsonRpcMessage;
    received.push(m);
    if (m.method && m.id !== undefined && m.id !== null) {
      input.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: onServerRequest(m) }) + "\n");
    } else if (!m.method) {
      byId.set(JSON.stringify(m.id), m);
    }
    wake?.();
  });
  const done = start(input, output);
  const responses: JsonRpcMessage[] = [];
  for (const m of messages) {
    input.write(JSON.stringify(m) + "\n");
    if (m.id === undefined) continue;
    const key = JSON.stringify(m.id);
    while (!byId.has(key)) await new Promise<void>((r) => (wake = r));
    responses.push(byId.get(key)!);
  }
  input.end();
  await done;
  return { received, responses };
}

export function textOf(m: JsonRpcMessage): string | undefined {
  return (m.result as { content?: { text?: string }[] })?.content?.[0]?.text;
}
