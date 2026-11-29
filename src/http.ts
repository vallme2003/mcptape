import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { Answers } from "./answers.ts";
import type { Cassette, JsonRpcMessage } from "./cassette.ts";
import { Recorder } from "./recorder.ts";
import type { RedactionConfig } from "./redact.ts";
import { isServerRequest, ReplaySession, type ReplayReport, type SessionOptions } from "./session.ts";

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

export interface HttpRecordOptions extends AccessOptions {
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
  const rec = new Recorder({ url: upstream.origin + upstream.pathname }, "http", opts.redaction);
  const host = opts.host ?? "127.0.0.1";
  let exchanges = 0;

  const server = createServer(async (req, res) => {
    if (refused(req, res, host, opts)) return;
    const ch = ++exchanges;
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    try {
      const target = targetUrl(upstream, req.url);
      if (!target) return void res.writeHead(400).end();
      const body = await readBody(req);
      if (body.length && isJson(req.headers["content-type"])) rec.line("c2s", body.toString("utf8"), ch);

      const upstreamRes = await fetch(target, {
        method: req.method,
        headers: forwardHeaders(req.headers),
        body: body.length ? new Uint8Array(body) : undefined,
        redirect: "manual",
        signal: gone.signal,
      });

      res.writeHead(upstreamRes.status, responseHeaders(upstreamRes.headers));
      res.flushHeaders();
      if (!upstreamRes.body) return void res.end();

      const type = upstreamRes.headers.get("content-type") ?? "";
      const isSse = type.includes("text/event-stream");
      const sse = new SseParser((data) => {
        if (data.trim()) rec.line("s2c", data, ch);
      });
      const utf8 = new TextDecoder();
      let json = "";
      for await (const chunk of upstreamRes.body as unknown as AsyncIterable<Uint8Array>) {
        // Log before passing on: once the client has a message, its next one may overtake us.
        if (isSse) sse.push(utf8.decode(chunk, { stream: true }));
        else if (isJson(type)) json += utf8.decode(chunk, { stream: true });
        if (!res.write(chunk)) await once(res, "drain", { signal: gone.signal });
      }
      if (json.trim()) rec.line("s2c", json + utf8.decode(), ch);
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
      await rec.save(opts.cassettePath);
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

/**
 * Serve a cassette as a Streamable HTTP MCP server. A request whose recording
 * carried server messages (progress, sampling) is answered as an SSE stream;
 * everything else gets a plain JSON body.
 */
export async function replayHttp(
  cassette: Cassette,
  opts: HttpReplayOptions = {},
): Promise<HttpHandle & { report(): ReplayReport }> {
  const session = new ReplaySession(cassette, opts);
  const sessionId = "mcptape-replay";
  const host = opts.host ?? "127.0.0.1";
  const answers = new Answers(opts.serverRequestTimeoutMs);

  const server = createServer(async (req, res) => {
    if (refused(req, res, host, opts)) return;
    if (req.method === "DELETE") return void res.writeHead(200).end();
    if (req.method !== "POST") {
      return void res.writeHead(405, { allow: "POST, DELETE" }).end();
    }
    let msgs: JsonRpcMessage[];
    let batch = false;
    try {
      const parsed = JSON.parse((await readBody(req)).toString("utf8"));
      batch = Array.isArray(parsed);
      msgs = batch ? parsed : [parsed];
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
    }

    // The client answers a replayed server request with a POST of its own.
    for (const m of msgs) if (!m.method) answers.settle(m.id);

    const replies = msgs.map((m) => session.handle(m)).filter((r) => r !== undefined);
    const headers: Record<string, string> = { "mcp-session-id": sessionId };
    if (replies.length === 0) return void res.writeHead(202, headers).end();

    const delay = Math.max(...replies.map((r) => r.delayMs));
    const streamed = replies.some((r) => r.before.length || r.after.length);
    if (!streamed) {
      if (delay) await sleep(delay);
      const body = batch ? replies.map((r) => r.response) : replies[0].response;
      res.writeHead(200, { ...headers, "content-type": "application/json" });
      return void res.end(JSON.stringify(body));
    }

    res.writeHead(200, { ...headers, "content-type": "text/event-stream", "cache-control": "no-cache" });
    const event = (m: JsonRpcMessage) => res.write(`event: message\ndata: ${JSON.stringify(m)}\n\n`);
    const outstanding = new Set<string>();
    res.on("close", () => outstanding.forEach((id) => answers.settle(id)));
    for (const r of replies) {
      for (const m of r.before) {
        if (res.destroyed) return;
        if (!isServerRequest(m)) {
          event(m);
          continue;
        }
        const id = String(m.id);
        outstanding.add(id);
        const answered = answers.expect(id);
        event(m);
        await answered;
        outstanding.delete(id);
      }
      if (r.delayMs) await sleep(r.delayMs);
      event(r.response);
      r.after.forEach(event);
    }
    res.end();
  });

  const url = await listen(server, opts.port ?? 0, host, opts.path ?? "/mcp");
  return { url, server, close: () => (answers.close(), closeServer(server)), report: () => session.report() };
}

/** Incremental parser for text/event-stream; calls `onData` with each event's joined data lines. */
export class SseParser {
  private buf = "";
  private data: string[] = [];
  private skipLf = false;
  private readonly onData: (data: string) => void;

  constructor(onData: (data: string) => void) {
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
        if (this.data.length) this.onData(this.data.join("\n"));
        this.data = [];
      } else if (line.startsWith("data:")) {
        this.data.push(line.slice(line[5] === " " ? 6 : 5));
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

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function hostnameOf(url: string): string | undefined {
  return URL.canParse(url) ? new URL(url).hostname : undefined;
}

/**
 * Keep web pages from driving a local server: refuse foreign Origins, and
 * (when bound to loopback) foreign Host names, which is how DNS rebinding looks.
 */
function refused(req: IncomingMessage, res: ServerResponse, boundTo: string, opts: AccessOptions): boolean {
  const { origin } = req.headers;
  const originOk =
    origin === undefined || opts.allowedOrigins?.includes(origin) || LOOPBACK.has(hostnameOf(origin) ?? "");
  const local = LOOPBACK.has(boundTo) || boundTo === "::1";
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

