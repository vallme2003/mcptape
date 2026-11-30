import {
  canonical,
  declaredVersion,
  metaOf,
  progressTokenOf,
  SERVER_INFO,
  SUBSCRIPTION_ID,
  timeline,
  type Cassette,
  type Interaction,
  type JsonRpcId,
  type JsonRpcMessage,
  type Subscription,
} from "./cassette.ts";
import { Redactor } from "./redact.ts";

/** JSON-RPC error code returned when a request has no recording. */
export const NO_RECORDING = -32001;
const METHOD_NOT_FOUND = -32601;
const UNSUPPORTED_VERSION = -32022;

/**
 * Requests whose params legitimately differ between runs (client info) and
 * whose answer does not depend on them.
 */
const MATCH_BY_METHOD = new Set([
  "initialize",
  "server/discover",
  "ping",
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
]);

export interface SessionOptions {
  /** Wait each response's recorded latency before sending it. */
  realtime?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Redaction labels (`key:password`, `github-token`, …) whose values need no checking, or `all`. */
  acceptRedacted?: string[];
}

/** What to send back for one client request. */
export interface Reply {
  /** Server notifications and requests recorded while the request was outstanding. */
  before: JsonRpcMessage[];
  /** Absent for a subscription (which stays open) and for a request whose recording was cancelled. */
  response?: JsonRpcMessage;
  after: JsonRpcMessage[];
  delayMs: number;
  matched: boolean;
  /** HTTP status to use, when not 200. */
  status?: number;
  /** For a subscription: start delivering to `push`. Returns a function that ends it. */
  subscribe?: (push: (m: JsonRpcMessage) => void) => () => void;
  /** Call once the response is sent: delivers the change notifications that followed it. */
  sent: () => void;
}

export interface ReplayReport {
  matched: number;
  unmatched: { method: string; params: unknown }[];
  /**
   * Matched, but only because both values are redacted: replay can't tell the
   * recorded secret from another one. `labels` says which.
   */
  unverified: { method: string; params: unknown; labels: string[] }[];
  /** Recorded requests that the replayed client never sent. */
  unused: { method: string; params: unknown }[];
}

interface OpenSubscription {
  id: JsonRpcId;
  push: (m: JsonRpcMessage) => void;
  rest: Subscription["events"];
}

/**
 * The transport-independent half of replay: given a client request, decide
 * which recorded messages answer it. Server-initiated requests get fresh ids
 * so they can't collide with the client's; progress tokens and subscription
 * ids, which the client chooses, are replaced by the new client's.
 */
export class ReplaySession {
  /** Whether the recording holds answered requests of each protocol era. */
  readonly eras: { handshake: boolean; modern: boolean };
  private readonly exact = new Map<string, Interaction[]>();
  private readonly byMethod = new Map<string, Interaction[]>();
  private readonly cursor = new Map<unknown, number>();
  private readonly consumed = new Set<Interaction>();
  private readonly all: Interaction[];
  private readonly cancelled: Set<Interaction>;
  private readonly subscriptions: Subscription[];
  private readonly open = new Set<OpenSubscription>();
  private readonly redactor: Redactor;
  private readonly unmatched: ReplayReport["unmatched"] = [];
  private readonly unverified: ReplayReport["unverified"] = [];
  private readonly accepted: Set<string>;
  private readonly methods = new Set<string>();
  private readonly opts: SessionOptions;
  private serverRequestSeq = 0;
  private cassette: Cassette;

  constructor(cassette: Cassette, opts: SessionOptions = {}) {
    this.opts = opts;
    this.accepted = new Set(opts.acceptRedacted);
    this.cassette = cassette;
    this.redactor = cassette.redaction ? new Redactor(cassette.redaction, opts.env) : Redactor.none();
    const t = timeline(cassette);
    this.all = t.interactions;
    this.cancelled = new Set(t.cancelled);
    this.subscriptions = t.subscriptions;
    // A failed discovery probe is what a handshake-era server answers, so it isn't evidence of the modern era.
    const modern = this.all.filter((it) => declaredVersion(it.params) && !(it.method === "server/discover" && it.response.error));
    this.eras = { modern: modern.length > 0, handshake: this.all.some((it) => !declaredVersion(it.params)) };
    for (const it of [...this.all, ...t.cancelled]) {
      push(this.exact, keyOf(it.method, it.params), it);
      if (!hasCursor(it.params)) push(this.byMethod, eraOf(it.params) + it.method, it);
    }
  }

  /** Returns undefined for anything that isn't a request (notifications, client responses). */
  handle(msg: JsonRpcMessage): Reply | undefined {
    if (!msg.method || msg.id === undefined || msg.id === null) return undefined;
    const id = msg.id;
    this.methods.add(msg.method);
    const params = this.redactor.value(msg.params);
    if (msg.method === "subscriptions/listen") return this.listen(id, params);

    const hit = this.match(msg.method, params);
    if (!hit) return this.miss(id, msg.method, params);
    this.consumed.add(hit);
    this.check(msg.method, msg.params, params);
    const local = (ms: JsonRpcMessage[]) => ms.flatMap((m) => this.localize(m, hit, params));
    const base = { before: local(hit.during), after: local(hit.after), matched: true };
    if (this.cancelled.has(hit)) return { ...base, delayMs: 0, sent: () => {} };
    return {
      ...base,
      response: { jsonrpc: "2.0", id, ...hit.response },
      delayMs: this.opts.realtime ? hit.latencyMs : 0,
      ...(hit.status === undefined ? {} : { status: hit.status }),
      sent: () => this.deliver(),
    };
  }

  /** Whether all this client did was ask which protocol the server speaks. */
  get probeOnly(): boolean {
    return this.methods.size === 1 && this.methods.has("server/discover");
  }

  report(): ReplayReport {
    return {
      unverified: [...this.unverified],
      matched: this.consumed.size,
      unmatched: [...this.unmatched],
      unused: this.all
        .filter((it) => !this.consumed.has(it) && !MATCH_BY_METHOD.has(it.method))
        .map((it) => ({ method: it.method, params: it.params ?? null })),
    };
  }

  private check(method: string, raw: unknown, redacted: unknown): void {
    if (MATCH_BY_METHOD.has(method) || !raw || typeof raw !== "object") return;
    // Neither of these takes part in matching.
    const { _meta, inputResponses, ...compared } = raw as Record<string, unknown>;
    const labels = this.redactor.noting(compared).unchecked.filter((l) => !this.accepted.has(l) && !this.accepted.has("all"));
    if (labels.length) this.unverified.push({ method, params: redacted ?? null, labels });
  }

  /**
   * Identical requests are answered in recorded order; once the recordings run
   * out the last one repeats, so a retry loop still gets an answer.
   */
  private match(method: string, params: unknown): Interaction | undefined {
    const list =
      this.exact.get(keyOf(method, params)) ??
      (MATCH_BY_METHOD.has(method) && !hasCursor(params) ? this.byMethod.get(eraOf(params) + method) : undefined);
    return list && this.next(list);
  }

  private next<T>(list: T[]): T {
    const i = this.cursor.get(list) ?? 0;
    this.cursor.set(list, i + 1);
    return list[Math.min(i, list.length - 1)];
  }

  private miss(id: JsonRpcId, method: string, params: unknown): Reply {
    const error = (code: number, message: string, data?: unknown, status?: number): Reply => ({
      before: [],
      after: [],
      delayMs: 0,
      matched: false,
      ...(status === undefined ? {} : { status }),
      sent: () => {},
      response: { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } },
    });

    // Clients probe for the era before they know it. That isn't something the recording is missing.
    if (method === "server/discover") {
      if (!this.eras.modern) return error(METHOD_NOT_FOUND, "Method not found", undefined, 400);
      return { ...error(0, ""), matched: true, response: { jsonrpc: "2.0", id, result: this.discovered() } };
    }
    this.unmatched.push({ method, params: params ?? null });
    if (method === "initialize" && this.eras.modern) {
      const supported = this.versions();
      return error(UNSUPPORTED_VERSION, `mcptape: this recording holds only protocol ${supported.join(", ")}`, { supported }, 400);
    }
    return error(NO_RECORDING, `mcptape: no recorded response for ${method}`, { method, params: params ?? null });
  }

  private versions(): string[] {
    return [...new Set(this.all.map((it) => declaredVersion(it.params)).filter((v) => v !== undefined))];
  }

  /** A `server/discover` result for a recording whose client never asked, from what the recording shows. */
  private discovered(): Record<string, unknown> {
    const used = (prefix: string) => this.all.some((it) => it.method.startsWith(prefix) && !it.response.error);
    const asked = this.subscriptions.map((s) => (s.params as { notifications?: Record<string, unknown> })?.notifications ?? {});
    const capability = (prefix: string, flag: string) => {
      const listChanged = asked.some((n) => n[flag]);
      return used(prefix) || listChanged ? { [prefix.slice(0, -1)]: listChanged ? { listChanged: true } : {} } : {};
    };
    const info = this.all.map((it) => metaOf(it.response.result)[SERVER_INFO]).find((x) => x !== undefined);
    return {
      resultType: "complete",
      supportedVersions: this.versions(),
      capabilities: {
        ...capability("tools/", "toolsListChanged"),
        ...capability("prompts/", "promptsListChanged"),
        ...capability("resources/", "resourcesListChanged"),
      },
      ttlMs: 0,
      cacheScope: "private",
      ...(info === undefined ? {} : { _meta: { [SERVER_INFO]: info } }),
    };
  }

  private listen(id: JsonRpcId, params: unknown): Reply {
    const same = this.subscriptions.filter((s) => canonical(s.params ?? {}) === canonical(params ?? {}));
    if (!same.length) return this.miss(id, "subscriptions/listen", params);
    const i = this.cursor.get(canonical(params ?? {})) ?? 0;
    this.cursor.set(canonical(params ?? {}), i + 1);
    const recorded = same[Math.min(i, same.length - 1)];
    return {
      before: [],
      after: [],
      delayMs: 0,
      matched: true,
      sent: () => {},
      subscribe: (push) => {
        const sub: OpenSubscription = { id, push, rest: [...recorded.events] };
        this.open.add(sub);
        this.deliver();
        return () => void this.open.delete(sub);
      },
    };
  }

  /** Send each open subscription the notifications whose preceding request has been replayed. */
  private deliver(): void {
    for (const sub of this.open) {
      while (sub.rest.length && (!sub.rest[0].after || this.consumed.has(sub.rest[0].after))) {
        const { msg } = sub.rest.shift()!;
        sub.push(msg.method ? withMeta(msg, "params", sub.id) : { ...withMeta(msg, "result", sub.id), id: sub.id });
      }
    }
  }

  private localize(m: JsonRpcMessage, hit: Interaction, params: unknown): JsonRpcMessage[] {
    const token = progressTokenOf(m);
    if (token !== undefined && token === metaOf(hit.params).progressToken) {
      const mine = metaOf(params).progressToken;
      // A client that didn't ask for progress must not be sent any.
      return mine === undefined ? [] : [{ ...m, params: { ...(m.params as object), progressToken: mine } }];
    }
    if (!isServerRequest(m)) return [m];
    return [{ ...m, id: `mcptape-${++this.serverRequestSeq}` }];
  }
}

function withMeta(m: JsonRpcMessage, where: "params" | "result", id: JsonRpcId): JsonRpcMessage {
  if (m.error) return m;
  return { ...m, [where]: { ...(m[where] as object), _meta: { ...metaOf(m[where]), [SUBSCRIPTION_ID]: id } } };
}

export function isServerRequest(m: JsonRpcMessage): boolean {
  return !!m.method && m.id !== undefined && m.id !== null;
}

/** Enough for a client to notice one message before the next. */
const PROGRESS_GAP_MS = 5;

/**
 * Play one reply in order, waiting for the client to answer server requests.
 * `expect` must be called before sending, so a fast answer isn't missed.
 */
export async function play(
  reply: Reply,
  send: (m: JsonRpcMessage) => void,
  expect: (id: string) => Promise<void>,
  after: (m: JsonRpcMessage) => void = send,
): Promise<void> {
  for (const m of reply.before) {
    const answered = isServerRequest(m) ? expect(String(m.id)) : undefined;
    send(m);
    await answered;
    // The official client drops progress that arrives in one burst with the result.
    if (progressTokenOf(m) !== undefined) await new Promise((r) => setTimeout(r, PROGRESS_GAP_MS));
  }
  if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
  if (reply.response) send(reply.response);
  reply.after.forEach(after);
  reply.sent();
}

export function formatReport(r: ReplayReport): string {
  const unverified = r.unverified.length ? `, ${r.unverified.length} unverified` : "";
  const lines = [`mcptape replay: ${r.matched} matched, ${r.unmatched.length} unmatched, ${r.unused.length} unused${unverified}`];
  for (const u of r.unmatched) lines.push(`  unmatched: ${u.method} ${canonical(u.params)}`);
  for (const u of r.unused) lines.push(`  unused:    ${u.method} ${canonical(u.params)}`);
  for (const u of r.unverified) lines.push(`  unverified: ${u.method} ${canonical(u.params)} (${u.labels.join(", ")})`);
  if (r.unverified.length) {
    lines.push("  Unverified values are redacted, so replay can't tell the recorded one from another. Record with --redact-env <NAME> to check them, or pass --accept-redacted <label>.");
  }
  return lines.join("\n") + "\n";
}

/** Nothing was missing, left over or unverified. */
export function isClean(r: ReplayReport): boolean {
  return r.unmatched.length === 0 && r.unused.length === 0 && r.unverified.length === 0;
}

/** Results differ between eras (`resultType`, for one), so a request is only answered from its own. */
function eraOf(params: unknown): string {
  return declaredVersion(params) ? "modern " : "handshake ";
}

/**
 * What identifies a request: method and params, without `_meta`. The client's
 * answers to input requests count by name only: like answers to sampling over
 * the older protocol, they may differ on replay.
 */
function keyOf(method: string, params: unknown): string {
  const p = { ...((params as Record<string, unknown> | undefined) ?? {}) };
  if (p.inputResponses && typeof p.inputResponses === "object") p.inputResponses = Object.keys(p.inputResponses).sort();
  return `${eraOf(params)}${method} ${canonical(p)}`;
}

function hasCursor(params: unknown): boolean {
  return (params as { cursor?: unknown } | undefined | null)?.cursor !== undefined;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
