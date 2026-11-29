import { readFile, writeFile } from "node:fs/promises";
import type { RedactionConfig } from "./redact.ts";

export const FORMAT_VERSION = "0.3";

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
  /** HTTP exchange this message belongs to; ids are only unique within one client. */
  ch?: number;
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
 * Events tagged with an HTTP exchange (`ch`) are paired within it first, since
 * separate clients may use the same ids at the same time.
 */
export function interactions(cassette: Cassette): Interaction[] {
  type Open = Interaction & { t: number; ch?: number; done: boolean };
  const pending: Open[] = [];
  const order: Open[] = [];
  const done: Open[] = [];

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
        ch: ev.ch,
        done: false,
      };
      pending.push(it);
      order.push(it);
      continue;
    }
    if (isResponse(msg)) {
      const sameId = pending.filter((p) => p.id === msg.id);
      // Another exchange may carry the answer (a resumed SSE stream), but only if it's unambiguous.
      const it =
        ev.ch === undefined
          ? sameId.at(-1)
          : (sameId.find((p) => p.ch === ev.ch) ?? (sameId.length === 1 ? sameId[0] : undefined));
      if (!it) continue;
      pending.splice(pending.indexOf(it), 1);
      it.response = "error" in msg ? { error: msg.error } : { result: msg.result };
      it.latencyMs = ev.t - it.t;
      it.done = true;
      done.push(it);
      continue;
    }
    const own = (xs: Open[]) => (ev.ch === undefined ? undefined : xs.filter((x) => x.ch === ev.ch).at(-1));
    const open = own(pending);
    const closed = own(done);
    if (open) open.during.push(msg);
    else if (closed) closed.after.push(msg);
    else if (pending.length) pending.at(-1)!.during.push(msg);
    else done.at(-1)?.after.push(msg);
  }

  return order
    .filter((it) => it.done)
    .map(({ t: _t, ch: _c, done: _d, ...it }) => it);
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
