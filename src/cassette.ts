import { readFile, writeFile } from "node:fs/promises";

export const FORMAT_VERSION = "0.1";

export type Direction = "c2s" | "s2c";

export type JsonRpcId = string | number;

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: JsonRpcId | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface TapeEvent {
  /** Milliseconds since recording started. */
  t: number;
  dir: Direction;
  msg: JsonRpcMessage;
}

export interface Cassette {
  mcptape: string;
  recordedAt: string;
  server: { command: string[] };
  events: TapeEvent[];
}

export interface Interaction {
  method: string;
  params: unknown;
  response: Pick<JsonRpcMessage, "result" | "error">;
  latencyMs: number;
}

export async function readCassette(path: string): Promise<Cassette> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as Cassette;
  if (typeof parsed?.mcptape !== "string" || !Array.isArray(parsed.events)) {
    throw new Error(`${path} is not an mcptape cassette`);
  }
  const major = parsed.mcptape.split(".")[0];
  if (major !== FORMAT_VERSION.split(".")[0]) {
    throw new Error(
      `${path} uses cassette format ${parsed.mcptape}; this mcptape reads ${FORMAT_VERSION}`,
    );
  }
  return parsed;
}

export async function writeCassette(path: string, cassette: Cassette): Promise<void> {
  await writeFile(path, JSON.stringify(cassette, null, 2) + "\n");
}

/**
 * Pair each client request with the server response that carries its id.
 * Requests with no response (the session ended first) are dropped.
 */
export function interactions(cassette: Cassette): Interaction[] {
  const pending = new Map<string, TapeEvent>();
  const out: Interaction[] = [];
  for (const ev of cassette.events) {
    const { msg } = ev;
    if (msg.id === undefined || msg.id === null) continue;
    const key = JSON.stringify(msg.id);
    if (ev.dir === "c2s" && msg.method) {
      pending.set(key, ev);
    } else if (ev.dir === "s2c" && !msg.method) {
      const req = pending.get(key);
      if (!req) continue;
      pending.delete(key);
      out.push({
        method: req.msg.method!,
        params: req.msg.params,
        response: "error" in msg ? { error: msg.error } : { result: msg.result },
        latencyMs: ev.t - req.t,
      });
    }
  }
  return out;
}

/** Stable JSON: object keys sorted, `_meta` dropped (it carries per-run tokens). */
export function canonical(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([k]) => k !== "_meta")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, normalize(v)]);
    return Object.fromEntries(entries);
  }
  return value;
}
