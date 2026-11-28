import { canonical, interactions, type Cassette, type Interaction, type JsonRpcMessage } from "./cassette.ts";
import { Redactor } from "./redact.ts";

/** JSON-RPC error code returned when a request has no recording. */
export const NO_RECORDING = -32001;

/**
 * Requests whose params legitimately differ between runs (client info,
 * pagination cursors left out) and whose answer does not depend on them.
 */
const MATCH_BY_METHOD = new Set([
  "initialize",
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
}

/** What to send back for one client request. */
export interface Reply {
  /** Server notifications and requests recorded while the request was outstanding. */
  before: JsonRpcMessage[];
  response: JsonRpcMessage;
  after: JsonRpcMessage[];
  delayMs: number;
  matched: boolean;
}

export interface ReplayReport {
  matched: number;
  unmatched: { method: string; params: unknown }[];
  /** Recorded requests that the replayed client never sent. */
  unused: { method: string; params: unknown }[];
}

/**
 * The transport-independent half of replay: given a client request, decide
 * which recorded messages answer it. Server-initiated requests get fresh ids
 * so they can't collide with the client's.
 */
export class ReplaySession {
  private readonly exact = new Map<string, Interaction[]>();
  private readonly byMethod = new Map<string, Interaction[]>();
  private readonly cursor = new Map<Interaction[], number>();
  private readonly consumed = new Set<Interaction>();
  private readonly all: Interaction[];
  private readonly redactor: Redactor;
  private readonly unmatched: ReplayReport["unmatched"] = [];
  private serverRequestSeq = 0;

  private readonly opts: SessionOptions;

  constructor(cassette: Cassette, opts: SessionOptions = {}) {
    this.opts = opts;
    this.redactor = cassette.redaction ? new Redactor(cassette.redaction, opts.env) : Redactor.none();
    this.all = interactions(cassette);
    for (const it of this.all) {
      push(this.exact, keyOf(it.method, it.params), it);
      push(this.byMethod, it.method, it);
    }
  }

  /** Returns undefined for anything that isn't a request (notifications, client responses). */
  handle(msg: JsonRpcMessage): Reply | undefined {
    if (!msg.method || msg.id === undefined || msg.id === null) return undefined;
    const params = this.redactor.value(msg.params);
    const hit = this.match(msg.method, params);
    if (!hit) {
      this.unmatched.push({ method: msg.method, params: params ?? null });
      return {
        before: [],
        after: [],
        delayMs: 0,
        matched: false,
        response: {
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: NO_RECORDING,
            message: `mcptape: no recorded response for ${msg.method}`,
            data: { method: msg.method, params: params ?? null },
          },
        },
      };
    }
    this.consumed.add(hit);
    return {
      before: hit.during.map((m) => this.renumber(m)),
      response: { jsonrpc: "2.0", id: msg.id, ...hit.response },
      after: hit.after.map((m) => this.renumber(m)),
      delayMs: this.opts.realtime ? hit.latencyMs : 0,
      matched: true,
    };
  }

  report(): ReplayReport {
    return {
      matched: this.consumed.size,
      unmatched: [...this.unmatched],
      unused: this.all
        .filter((it) => !this.consumed.has(it) && !MATCH_BY_METHOD.has(it.method))
        .map((it) => ({ method: it.method, params: it.params ?? null })),
    };
  }

  /**
   * Identical requests are answered in recorded order; once the recordings run
   * out the last one repeats, so a retry loop still gets an answer.
   */
  private match(method: string, params: unknown): Interaction | undefined {
    const list =
      this.exact.get(keyOf(method, params)) ??
      (MATCH_BY_METHOD.has(method) ? this.byMethod.get(method) : undefined);
    if (!list) return undefined;
    const i = this.cursor.get(list) ?? 0;
    this.cursor.set(list, i + 1);
    return list[Math.min(i, list.length - 1)];
  }

  private renumber(m: JsonRpcMessage): JsonRpcMessage {
    if (!m.method || m.id === undefined || m.id === null) return m;
    return { ...m, id: `mcptape-${++this.serverRequestSeq}` };
  }
}

export function isServerRequest(m: JsonRpcMessage): boolean {
  return !!m.method && m.id !== undefined && m.id !== null;
}

export function formatReport(r: ReplayReport): string {
  const lines = [`mcptape replay: ${r.matched} matched, ${r.unmatched.length} unmatched, ${r.unused.length} unused`];
  for (const u of r.unmatched) lines.push(`  unmatched: ${u.method} ${canonical(u.params)}`);
  for (const u of r.unused) lines.push(`  unused:    ${u.method} ${canonical(u.params)}`);
  return lines.join("\n") + "\n";
}

function keyOf(method: string, params: unknown): string {
  return `${method} ${canonical(params ?? null)}`;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
