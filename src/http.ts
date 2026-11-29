import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { Answers } from "./answers.ts";
import { declaredVersion, type Cassette, type JsonRpcMessage } from "./cassette.ts";
import { requireSecure } from "./oauth.ts";
import { Recorder } from "./recorder.ts";
import type { RedactionConfig } from "./redact.ts";
import { play, ReplaySession, type ReplayReport, type SessionOptions } from "./session.ts";

/** Hop-by-hop headers that must not be forwarded by a proxy (RFC 9110 §7.6.1). */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  // Not hop-by-hop, but ours to decide: fetch() can't send Expect, and we ask for uncompressed bodies.
  "expect",
  "accept-encoding",
]);

/** Encodings fetch() decodes for us, leaving a Content-Encoding header that no longer describes the body. */
const DECODED = /^\s*(?:x-)?(?:gzip|deflate|br|zstd)\s*$/i;

export interface AccessOptions {
  /** Browser origins to accept besides loopback ones, e.g. `https://app.example`. */
  allowedOrigins?: string[];
}

export interface HttpHandle {
  url: string;
  server: Server;
  /** Stop listening. For a recording, also writes the cassette. */
  close(): Promise<void>;
}

/** Credentials mcptape adds itself, so the client needs none. Never recorded. */
export interface Credentials {
  headers(): Promise<Record<string, string>>;
  /** The server refused them. Resolves true if it's worth one more try. */
  refused?(response: Response): Promise<boolean>;
  /** Recording is over and saved. */
  close?(): Promise<void>;
}

export interface HttpRecordOptions extends AccessOptions {
  credentials?: Credentials;
  cassettePath: string;
  upstream: string;
  port?: number;
  host?: string;
  redaction?: RedactionConfig;
}

/**
 * Reverse proxy for a Streamable HTTP MCP server. Every request is forwarded
 * to the same path on the upstream's origin, and never to another host; JSON and SSE bodies in both directions
 * are logged as they pass. Headers are forwarded but never recorded.
 */
export async function recordHttp(opts: HttpRecordOptions): Promise<HttpHandle> {
  const upstream = new URL(opts.upstream);
  // The query and userinfo of the URL can hold credentials, so they are not recorded.
  const host = opts.host ?? "127.0.0.1";
  if (opts.credentials) {
    requireSecure(upstream.href, "credentials");
    if (!isLoopback(host)) throw new Error("with credentials, record only listens on this machine: anyone who can reach the port could use them");
  }
  const rec = new Recorder({ url: upstream.origin + upstream.pathname }, "http", opts.redaction);
  let exchanges = 0;

  /** Legacy HTTP+SSE: where each stream told its client to POST. */
  const endpoints = new Map<string, number>();
  /** Which exchange first carried an SSE event id, so a resumed stream continues it. */
  const seenEvents = new Map<string, number>();

  const server = createServer(async (req, res) => {
    if (refused(req, res, host, opts, !!opts.credentials)) return;
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    try {
      const target = targetUrl(upstream, req.url);
      if (!target) return void res.writeHead(400).end();
      // Our credentials are for the MCP endpoint, not for everything else on that host.
      if (opts.credentials && target.pathname !== upstream.pathname && !endpoints.has(target.pathname + target.search)) {
        return void res.writeHead(404).end();
      }
      const requestSession = String(req.headers["mcp-session-id"] ?? "");
      const ch =
        endpoints.get(target.pathname + target.search) ??
        seenEvents.get(`${requestSession} ${req.headers["last-event-id"]}`) ??
        ++exchanges;
      const body = await readBody(req);
      if (isJson(req.headers["content-type"]) && body.includes('"jsonrpc"')) rec.line("c2s", body.toString("utf8"), { ch });

      const send = async () => {
        const headers = forwardHeaders(req.headers);
        for (const [k, v] of Object.entries((await opts.credentials?.headers()) ?? {})) headers.set(k, v);
        return fetch(target, {
          method: req.method,
          headers,
          body: body.length ? new Uint8Array(body) : undefined,
          redirect: "manual",
          signal: gone.signal,
        });
      };
      let upstreamRes = await send();
      if ((upstreamRes.status === 401 || upstreamRes.status === 403) && (await opts.credentials?.refused?.(upstreamRes))) {
        await upstreamRes.body?.cancel();
        upstreamRes = await send();
      }

      const headers = responseHeaders(upstreamRes.headers);
      // The credentials are ours: a challenge would only send the client off to log in to the wrong place.
      if (opts.credentials) delete headers["www-authenticate"];
      const type = upstreamRes.headers.get("content-type") ?? "";
      const isSse = type.includes("text/event-stream");
      const session = upstreamRes.headers.get("mcp-session-id") ?? requestSession;
      const at = upstreamRes.ok ? { ch } : { ch, status: upstreamRes.status };
      const sse = new SseParser((data, event, id) => {
        if (event === "endpoint") {
          rec.cassette.transport = "sse";
          const e = URL.canParse(data, target.href) ? new URL(data, target.href) : undefined;
          if (e?.origin === upstream.origin) endpoints.set(e.pathname + e.search, ch);
          return;
        }
        if (id) {
          // A server resending events after a reconnect isn't saying them twice.
          const key = `${session} ${id}`;
          if (session && seenEvents.has(key)) return;
          if (session) seenEvents.set(key, ch);
        }
        if (data.trim()) rec.line("s2c", data, at);
      });
      const endpointRewriter = isSse && req.method === "GET" ? rewriteEndpoint(upstream) : undefined;

      res.writeHead(upstreamRes.status, headers);
      res.flushHeaders();
      if (!upstreamRes.body) return void res.end();
      const utf8 = new TextDecoder();
      let json = "";
      for await (const chunk of upstreamRes.body as unknown as AsyncIterable<Uint8Array>) {
        // Log before passing on: once the client has a message, its next one may overtake us.
        if (isSse) sse.push(utf8.decode(chunk, { stream: true }));
        else if (isJson(type)) json += utf8.decode(chunk, { stream: true });
        const bytes = endpointRewriter ? endpointRewriter(chunk) : chunk;
        if (bytes.length && !res.write(bytes)) await once(res, "drain", { signal: gone.signal });
      }
      // Only JSON-RPC belongs in the log, not (say) OAuth metadata that passes through.
      if (/"jsonrpc"/.test(json)) rec.line("s2c", json + utf8.decode(), at);
      res.end();
    } catch (err) {
      if (gone.signal.aborted) return;
      // Once a body has started, an error page would be read as part of it: cut the connection instead.
      if (res.headersSent) return void res.destroy();
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`mcptape: upstream error: ${(err as Error).message}\n`);
    }
  });

  const url = await listen(server, opts.port ?? 0, host, upstream.pathname);
  return {
    url,
    server,
    close: async () => {
      await closeServer(server);
      try {
        await rec.save(opts.cassettePath);
      } finally {
        await opts.credentials?.close?.();
      }
    },
  };
}

export interface HttpReplayOptions extends SessionOptions, AccessOptions {
  /** How long to wait for the client to answer a replayed server request. */
  serverRequestTimeoutMs?: number;
  port?: number;
  host?: string;
  path?: string;
}

/** One SSE response, with the events it has carried so a client can resume it. */
class EventStream {
  readonly id: number;
  private readonly sent: string[] = [];
  private res: ServerResponse | undefined;
  private ended = false;
  private readonly resumable: boolean;

  constructor(id: number, resumable: boolean) {
    this.id = id;
    this.resumable = resumable;
  }

  attach(res: ServerResponse, headers: Record<string, string>, fromEvent = 0): void {
    this.res = res;
    res.writeHead(200, { ...headers, "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
    res.flushHeaders();
    for (const e of this.sent.slice(fromEvent)) res.write(e);
    if (this.ended) res.end();
  }

  get connected(): boolean {
    return !!this.res && !this.res.destroyed && !this.res.writableEnded;
  }

  send = (m: JsonRpcMessage): void => {
    const id = this.resumable ? `id: ${this.id}-${this.sent.length + 1}\n` : "";
    const text = `event: message\n${id}data: ${JSON.stringify(m)}\n\n`;
    if (this.resumable) this.sent.push(text);
    if (this.connected) this.res!.write(text);
  };

  end(): void {
    this.ended = true;
    if (this.connected) this.res!.end();
  }
}

/**
 * Serve a cassette over HTTP, as the transport it was recorded from:
 * Streamable HTTP of either protocol era, or the older HTTP+SSE. A stdio
 * recording is served as Streamable HTTP.
 */
export async function replayHttp(
  cassette: Cassette,
  opts: HttpReplayOptions = {},
): Promise<HttpHandle & { report(): ReplayReport }> {
  const session = new ReplaySession(cassette, opts);
  const host = opts.host ?? "127.0.0.1";
  const answers = new Answers(opts.serverRequestTimeoutMs);
  const recordedPath = cassette.server.url && URL.canParse(cassette.server.url) ? new URL(cassette.server.url).pathname : undefined;
  const oldSse = cassette.transport === "sse";
  const path = opts.path ?? (recordedPath && recordedPath !== "/" ? recordedPath : oldSse ? "/sse" : "/mcp");
  const expect = (id: string) => answers.expect(id);

  let streamSeq = 0;
  const streams = new Map<number, EventStream>();
  const newStream = (resumable: boolean) => {
    const s = new EventStream(++streamSeq, resumable);
    if (resumable) streams.set(s.id, s);
    return s;
  };
  /** Each client's standalone GET stream, by session id. */
  const standalone = new Map<string, EventStream>();
  const oldStreams = new Map<string, EventStream>();

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { ...headers, "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    if (refused(req, res, host, opts)) return;
    const url = new URL(req.url?.startsWith("/") ? `http://x${req.url}` : "http://x/");
    const sessionId = String(req.headers["mcp-session-id"] ?? "");

    if (req.method === "GET" && oldSse) {
      const id = randomUUID();
      const stream = newStream(false);
      oldStreams.set(id, stream);
      res.on("close", () => oldStreams.delete(id));
      stream.attach(res, {});
      res.write(`event: endpoint\ndata: /mcptape/message?sessionId=${id}\n\n`);
      return;
    }
    if (req.method === "GET" && session.eras.handshake) {
      const last = /^(\d+)-(\d+)$/.exec(String(req.headers["last-event-id"] ?? ""));
      const resumed = last && streams.get(Number(last[1]));
      if (resumed) return resumed.attach(res, {}, Number(last[2]));
      const stream = newStream(true);
      standalone.set(sessionId, stream);
      return stream.attach(res, {});
    }
    if (req.method === "DELETE" && session.eras.handshake) {
      standalone.get(sessionId)?.end();
      standalone.delete(sessionId);
      return void res.writeHead(200).end();
    }
    const oldStream = oldStreams.get(url.searchParams.get("sessionId") ?? "");
    if (req.method !== "POST" || (oldSse && !oldStream)) {
      return void res.writeHead(405, { allow: oldSse ? "GET" : session.eras.handshake ? "GET, POST, DELETE" : "POST" }).end();
    }

    let msgs: JsonRpcMessage[];
    let batch = false;
    try {
      const parsed = JSON.parse((await readBody(req)).toString("utf8"));
      batch = Array.isArray(parsed);
      msgs = batch ? parsed : [parsed];
    } catch {
      return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    // The client answers a replayed server request with a POST of its own.
    for (const m of msgs) if (!m.method) answers.settle(m.id);

    const replies = msgs.map((m) => session.handle(m)).filter((r) => r !== undefined);
    const headers: Record<string, string> = {};
    if (msgs.some((m) => m.method === "initialize")) headers["mcp-session-id"] = randomUUID();

    if (oldStream) {
      res.writeHead(202).end();
      for (const r of replies) await play(r, oldStream.send, expect);
      return;
    }
    if (replies.length === 0) return void res.writeHead(202, headers).end();

    const subscription = replies.find((r) => r.subscribe);
    if (subscription) {
      const stream = newStream(false);
      stream.attach(res, headers);
      const stop = subscription.subscribe!((m) => {
        stream.send(m);
        if (!m.method) stream.end();
      });
      res.on("close", stop);
      return;
    }

    // Later messages go on the client's standalone stream if it has one, else ahead of the response.
    const apart = standalone.get(sessionId);
    const onStandalone = apart?.connected ? apart.send : undefined;
    for (const r of replies) {
      if (!onStandalone) r.before.push(...r.after.splice(0));
    }
    if (replies.every((r) => r.before.length === 0 && r.response)) {
      const delay = Math.max(...replies.map((r) => r.delayMs));
      if (delay) await sleep(delay);
      json(res, replies[0].status ?? 200, batch ? replies.map((r) => r.response) : replies[0].response, headers);
      for (const r of replies) {
        if (onStandalone) r.after.forEach(onStandalone);
        r.sent();
      }
      return;
    }
    const modern = msgs.some((m) => declaredVersion(m.params));
    const stream = newStream(!modern);
    stream.attach(res, headers);
    for (const r of replies) await play(r, stream.send, expect, onStandalone);
    // A request the recorded client cancelled has no response: leave it to this client to hang up too.
    if (replies.every((r) => r.response)) stream.end();
  });

  const url = await listen(server, opts.port ?? 0, host, path);
  return { url, server, close: () => (answers.close(), closeServer(server)), report: () => session.report() };
}

/** Incremental parser for text/event-stream; calls `onData` with each event's joined data lines, name and id. */
export class SseParser {
  private buf = "";
  private data: string[] = [];
  private skipLf = false;
  private event: string | undefined;
  private id: string | undefined;
  private readonly onData: (data: string, event: string | undefined, id: string | undefined) => void;

  constructor(onData: (data: string, event: string | undefined, id: string | undefined) => void) {
    this.onData = onData;
  }

  push(text: string): void {
    if (!text) return;
    // A CRLF split across chunks is one line ending, not two.
    this.buf += this.skipLf && text[0] === "\n" ? text.slice(1) : text;
    this.skipLf = text.endsWith("\r");
    let nl: number;
    while ((nl = this.buf.search(/\r\n|\r|\n/)) !== -1) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + (this.buf.startsWith("\r\n", nl) ? 2 : 1));
      if (line === "") {
        if (this.data.length) this.onData(this.data.join("\n"), this.event, this.id);
        this.data = [];
        this.event = this.id = undefined;
      } else {
        const m = /^(data|event|id):? ?(.*)$/.exec(line);
        if (m?.[1] === "data") this.data.push(m[2]);
        else if (m?.[1] === "event") this.event = m[2];
        else if (m?.[1] === "id") this.id = m[2];
      }
    }
  }
}

function isJson(type: string | undefined): boolean {
  return !!type && type.includes("application/json");
}

/**
 * Set the path on the upstream URL; never resolve the request target against
 * it. `//other.host/x` resolved as a URL reference would change the host and
 * send the client's credentials there.
 */
function targetUrl(upstream: URL, requestTarget: string | undefined): URL | undefined {
  if (!requestTarget?.startsWith("/")) return undefined;
  const q = requestTarget.indexOf("?");
  const path = q === -1 ? requestTarget : requestTarget.slice(0, q);
  const target = new URL(upstream.origin);
  target.pathname = path === "/" ? upstream.pathname : path;
  target.search = q !== -1 ? requestTarget.slice(q) : target.pathname === upstream.pathname ? upstream.search : "";
  return target.origin === upstream.origin ? target : undefined;
}

/**
 * Legacy HTTP+SSE servers may name their POST endpoint with an absolute URL.
 * Make it relative, so the client keeps talking to the proxy. Only the first
 * event of the stream can be one; everything else passes through untouched.
 */
function rewriteEndpoint(upstream: URL): (chunk: Uint8Array) => Uint8Array {
  let held: Buffer | undefined = Buffer.alloc(0);
  return (chunk) => {
    if (!held) return chunk;
    held = Buffer.concat([held, chunk]);
    const text = held.toString("latin1");
    const couldBe = ["event: endpoint", "event:endpoint"].some((e) => e.startsWith(text.slice(0, e.length)));
    const complete = /\r?\n\r?\n/.test(text);
    if (couldBe && !complete && held.length < 65536) return Buffer.alloc(0);
    held = undefined;
    if (!couldBe) return Buffer.from(text, "latin1");
    const rewritten = text.replace(/^(data:? ?)(\S+)/m, (all, prefix: string, url: string) => {
      const e = URL.canParse(url) ? new URL(url) : undefined;
      return e?.origin === upstream.origin ? prefix + e.pathname + e.search : all;
    });
    return Buffer.from(rewritten, "latin1");
  };
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLoopback(host: string): boolean {
  return LOOPBACK.has(host) || host === "::1";
}

function hostnameOf(url: string): string | undefined {
  return URL.canParse(url) ? new URL(url).hostname : undefined;
}

/**
 * Keep web pages from driving a local server: refuse foreign Origins, and
 * (when bound to loopback) foreign Host names, which is how DNS rebinding looks.
 */
function refused(req: IncomingMessage, res: ServerResponse, boundTo: string, opts: AccessOptions, strict = false): boolean {
  const { origin } = req.headers;
  const originOk =
    origin === undefined || opts.allowedOrigins?.includes(origin) || (!strict && LOOPBACK.has(hostnameOf(origin) ?? ""));
  const local = isLoopback(boundTo);
  const hostOk = !local || LOOPBACK.has(hostnameOf(`http://${req.headers.host}`) ?? "");
  if (originOk && hostOk) return false;
  res.writeHead(403, { "content-type": "text/plain" });
  res.end(`mcptape: refused ${originOk ? "Host" : "Origin"} header\n`);
  return true;
}

function forwardHeaders(h: IncomingMessage["headers"]): Headers {
  const perConnection = new Set((h.connection ?? "").split(",").map((s) => s.trim().toLowerCase()));
  const out = new Headers();
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || HOP_BY_HOP.has(k) || perConnection.has(k)) continue;
    out.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  out.set("accept-encoding", "identity");
  return out;
}

function responseHeaders(h: Headers): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  h.forEach((v, k) => {
    if (HOP_BY_HOP.has(k) || (k === "content-encoding" && DECODED.test(v))) return;
    out[k] = v;
  });
  const cookies = h.getSetCookie();
  if (cookies.length) out["set-cookie"] = cookies;
  return out;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

function listen(server: Server, port: number, host: string, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const { port: p } = server.address() as AddressInfo;
      resolve(`http://${host.includes(":") ? `[${host}]` : host}:${p}${path}`);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

