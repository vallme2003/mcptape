import { readFile, writeFile } from "node:fs/promises";
import type { RedactionConfig } from "./redact.ts";

export const FORMAT_VERSION = "0.6";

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
  /** HTTP status, when it was not 2xx. */
  status?: number;
  msg: JsonRpcMessage;
}

export interface Cassette {
  mcptape: string;
  recordedAt: string;
  transport?: "stdio" | "http" | "sse";
  server: { command?: string[]; url?: string };
  redaction?: RedactionConfig;
  events: TapeEvent[];
}

export interface Interaction {
  id: JsonRpcId;
  method: string;
  params: unknown;
  response: Pick<JsonRpcMessage, "result" | "error">;
  /** HTTP status of the response, when it was not 2xx. */
  status?: number;
  latencyMs: number;
  /** Server-to-client messages sent while this request was outstanding (progress, sampling, logging). */
  during: JsonRpcMessage[];
  /** Server-to-client messages sent after the response and before the next client request. */
  after: JsonRpcMessage[];
}

/** A `subscriptions/listen` request, which stays open instead of being answered. */
export interface Subscription {
  id: JsonRpcId;
  params: unknown;
  /** In recorded order. `after` is the request each one followed, if that came after the subscription opened. */
  events: { msg: JsonRpcMessage; after?: Interaction }[];
}

export interface Timeline {
  /** Answered requests. */
  interactions: Interaction[];
  subscriptions: Subscription[];
  /** Requests the client cancelled, and that got no answer. */
  cancelled: Interaction[];
}

const META = "io.modelcontextprotocol/";
export const PROTOCOL_VERSION = META + "protocolVersion";
export const SUBSCRIPTION_ID = META + "subscriptionId";
export const SERVER_INFO = META + "serverInfo";

export function metaOf(value: unknown): Record<string, unknown> {
  const meta = (value as { _meta?: unknown } | undefined | null)?._meta;
  return meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {};
}

/** The version a request declares for itself (2026-07-28 and later), or undefined for handshake-era requests. */
export function declaredVersion(params: unknown): string | undefined {
  const v = metaOf(params)[PROTOCOL_VERSION];
  return typeof v === "string" ? v : undefined;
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

/** The answered requests of a recording, in the order they were sent. See {@link timeline}. */
export function interactions(cassette: Cassette): Interaction[] {
  return timeline(cassette).interactions;
}

/**
 * Derive what happened from the event log. Each client request is paired with
 * the server response carrying its id. Every other server message belongs to:
 * the subscription it names; the request whose progress token it carries; or
 * else the most recently started request still outstanding, failing that the
 * last completed one. Events tagged with an HTTP exchange (`ch`) look within
 * it first, since separate clients may use the same ids at the same time.
 */
export function timeline(cassette: Cassette): Timeline {
  type Open = Interaction & { t: number; ch?: number; done: boolean; cancelled: boolean };
  type Sub = { sub: Subscription; ch?: number; since: number; events: { msg: JsonRpcMessage; after?: Open }[] };
  const order: Open[] = [];
  const pending: Open[] = [];
  const done: Open[] = [];
  const subs: Sub[] = [];
  const inExchange = <T extends { ch?: number }>(xs: T[], ch: number | undefined) =>
    ch === undefined ? [] : xs.filter((x) => x.ch === ch);

  for (const ev of cassette.events) {
    const { msg, ch } = ev;
    if (ev.dir === "c2s") {
      if (msg.method === "notifications/cancelled") {
        const id = (msg.params as { requestId?: unknown } | undefined)?.requestId;
        const it = pending.findLast((p) => p.id === id);
        if (it) it.cancelled = true;
      }
      if (!isRequest(msg)) continue;
      if (msg.method === "subscriptions/listen") {
        const events: Sub["events"] = [];
        subs.push({ sub: { id: msg.id!, params: msg.params, events: [] }, ch, since: order.length, events });
        continue;
      }
      const it: Open = {
        id: msg.id!,
        method: msg.method!,
        params: msg.params,
        response: {},
        latencyMs: 0,
        during: [],
        after: [],
        t: ev.t,
        ch,
        done: false,
        cancelled: false,
      };
      pending.push(it);
      order.push(it);
      continue;
    }

    if (isResponse(msg)) {
      const own = inExchange(pending, ch);
      const sameId = pending.filter((p) => p.id === msg.id);
      const it =
        ch === undefined
          ? sameId.at(-1)
          : (own.find((p) => p.id === msg.id) ??
            // An error sent before the server could read the request's id.
            (msg.id === null && msg.error && own.length === 1 ? own[0] : undefined) ??
            // Another exchange may carry the answer (a resumed SSE stream), but only if it's unambiguous.
            (sameId.length === 1 ? sameId[0] : undefined));
      if (!it) {
        const sub = subscriptionFor(msg.id, ch);
        sub?.events.push({ msg, after: anchor(sub) });
        continue;
      }
      pending.splice(pending.indexOf(it), 1);
      it.response = "error" in msg ? { error: msg.error } : { result: msg.result };
      if (ev.status !== undefined) it.status = ev.status;
      it.latencyMs = ev.t - it.t;
      it.done = true;
      done.push(it);
      continue;
    }

    const subId = metaOf(msg.params)[SUBSCRIPTION_ID];
    const sub = subId === undefined ? undefined : subscriptionFor(subId, ch);
    if (sub) {
      sub.events.push({ msg, after: anchor(sub) });
      continue;
    }
    const token = progressTokenOf(msg);
    const byToken = token === undefined ? [] : pending.filter((p) => metaOf(p.params).progressToken === token);
    const open = inExchange(byToken, ch).at(-1) ?? byToken.at(-1) ?? inExchange(pending, ch).at(-1);
    const closed = inExchange(done, ch).at(-1);
    if (open) open.during.push(msg);
    else if (closed) closed.after.push(msg);
    else if (pending.length) pending.at(-1)!.during.push(msg);
    else done.at(-1)?.after.push(msg);
  }

  function subscriptionFor(id: unknown, ch: number | undefined): Sub | undefined {
    const same = subs.filter((x) => x.sub.id === id);
    return inExchange(same, ch).at(-1) ?? same.at(-1);
  }
  function anchor(sub: Sub): Open | undefined {
    const it = pending.at(-1) ?? done.at(-1);
    return it && order.indexOf(it) >= sub.since ? it : undefined;
  }

  const clean = new Map<Open, Interaction>();
  for (const o of order) {
    const { t: _t, ch: _c, done: _d, cancelled: _x, ...it } = o;
    clean.set(o, it);
  }
  return {
    interactions: order.filter((o) => o.done).map((o) => clean.get(o)!),
    cancelled: order.filter((o) => !o.done && o.cancelled).map((o) => clean.get(o)!),
    subscriptions: subs.map(({ sub, events }) => ({
      ...sub,
      events: events.map(({ msg, after }) => ({ msg, ...(after?.done ? { after: clean.get(after)! } : {}) })),
    })),
  };
}

export function progressTokenOf(msg: JsonRpcMessage): unknown {
  return msg.method === "notifications/progress"
    ? (msg.params as { progressToken?: unknown } | undefined)?.progressToken
    : undefined;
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
