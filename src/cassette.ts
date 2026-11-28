import { readFile, writeFile } from "node:fs/promises";
import type { RedactionConfig } from "./redact.ts";

export const FORMAT_VERSION = "0.2";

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
  transport?: "stdio" | "http";
  server: { command?: string[]; url?: string };
  redaction?: RedactionConfig;
  events: TapeEvent[];
}

export interface Interaction {
  id: JsonRpcId;
  method: string;
  params: unknown;
  response: Pick<JsonRpcMessage, "result" | "error">;
  latencyMs: number;
  /** Server-to-client messages sent while this request was outstanding (progress, sampling, logging). */
  during: JsonRpcMessage[];
  /** Server-to-client messages sent after the response and before the next client request. */
  after: JsonRpcMessage[];
}

export async function readCassette(path: string): Promise<Cassette> {
  let parsed: Cassette;
  try {
    parsed = JSON.parse(await readFile(path, "utf8")) as Cassette;
  } catch (err) {
    throw new Error(`cannot read cassette ${path}: ${(err as Error).message}`);
  }
  if (typeof parsed?.mcptape !== "string" || !Array.isArray(parsed.events)) {
    throw new Error(`${path} is not an mcptape cassette`);
  }
  if (major(parsed.mcptape) !== major(FORMAT_VERSION)) {
    throw new Error(
      `${path} uses cassette format ${parsed.mcptape}; this mcptape reads ${major(FORMAT_VERSION)}.x`,
    );
  }
  return parsed;
}

function major(v: string): string {
  return v.split(".")[0];
}

export async function writeCassette(path: string, cassette: Cassette): Promise<void> {
  await writeFile(path, JSON.stringify(cassette, null, 2) + "\n");
}

const isRequest = (m: JsonRpcMessage) => !!m.method && m.id !== undefined && m.id !== null;
const isResponse = (m: JsonRpcMessage) => !m.method && m.id !== undefined;

/**
 * Pair each client request with the server response carrying its id, and
 * attach the other server messages to the request they belong to: the most
 * recently started request still outstanding, or failing that the last
 * completed one. Requests the session ended before answering are dropped.
 */
export function interactions(cassette: Cassette): Interaction[] {
  type Open = Interaction & { t: number; done: boolean };
  const pending = new Map<string, Open>();
  const order: Open[] = [];
  let lastDone: Interaction | undefined;

  for (const ev of cassette.events) {
    const { msg } = ev;
    if (ev.dir === "c2s") {
      if (!isRequest(msg)) continue;
      const it: Open = {
        id: msg.id!,
        method: msg.method!,
        params: msg.params,
        response: {},
        latencyMs: 0,
        during: [],
        after: [],
        t: ev.t,
        done: false,
      };
      pending.set(JSON.stringify(msg.id), it);
      order.push(it);
      continue;
    }
    if (isResponse(msg)) {
      const it = pending.get(JSON.stringify(msg.id));
      if (!it) continue;
      pending.delete(JSON.stringify(msg.id));
      it.response = "error" in msg ? { error: msg.error } : { result: msg.result };
      it.latencyMs = ev.t - it.t;
      it.done = true;
      lastDone = it;
      continue;
    }
    const open = [...pending.values()].at(-1);
    if (open) open.during.push(msg);
    else lastDone?.after.push(msg);
  }

  return order
    .filter((it) => it.done)
    .map(({ t: _t, done: _d, ...it }) => it);
}

/** Stable JSON: object keys sorted, `_meta` dropped (it carries per-run tokens). */
export function canonical(value: unknown): string {
  return JSON.stringify(normalize(value)) ?? "null";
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
