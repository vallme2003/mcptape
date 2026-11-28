import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { Cassette, JsonRpcMessage } from "./cassette.ts";
import { Recorder } from "./recorder.ts";
import type { RedactionConfig } from "./redact.ts";
import { ReplaySession, type ReplayReport, type SessionOptions } from "./session.ts";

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
]);

export interface HttpHandle {
  url: string;
  server: Server;
  /** Stop listening. For a recording, also writes the cassette. */
  close(): Promise<void>;
}

export interface HttpRecordOptions {
  cassettePath: string;
  upstream: string;
  port?: number;
  host?: string;
  redaction?: RedactionConfig;
}

/**
 * Reverse proxy for a Streamable HTTP MCP server. Every request is forwarded
 * to the same path under `upstream`; JSON and SSE bodies in both directions
 * are logged as they pass. Headers are forwarded but never recorded.
 */
export async function recordHttp(opts: HttpRecordOptions): Promise<HttpHandle> {
  const upstream = new URL(opts.upstream);
  const rec = new Recorder({ url: upstream.href }, "http", opts.redaction);

  const server = createServer(async (req, res) => {
    try {
      const body = await readBody(req);
      if (body.length && isJson(req.headers["content-type"])) rec.line("c2s", body.toString("utf8"));

      const target = new URL(req.url === "/" ? upstream.pathname + upstream.search : req.url!, upstream);
      const upstreamRes = await fetch(target, {
        method: req.method,
        headers: forwardHeaders(req.headers),
        body: body.length ? new Uint8Array(body) : undefined,
        redirect: "manual",
      });

      const headers: Record<string, string> = {};
      upstreamRes.headers.forEach((v, k) => {
        if (!HOP_BY_HOP.has(k)) headers[k] = v;
      });
      res.writeHead(upstreamRes.status, headers);
      if (!upstreamRes.body) return void res.end();

      const type = upstreamRes.headers.get("content-type") ?? "";
      const sse = type.includes("text/event-stream") ? new SseParser((data) => rec.line("s2c", data)) : undefined;
      const chunks: Buffer[] = [];
      for await (const chunk of upstreamRes.body as unknown as AsyncIterable<Uint8Array>) {
        const buf = Buffer.from(chunk);
        res.write(buf);
        if (sse) sse.push(buf.toString("utf8"));
        else chunks.push(buf);
      }
      res.end();
      if (!sse && isJson(type)) {
        const text = Buffer.concat(chunks).toString("utf8");
        if (text.trim()) rec.line("s2c", text);
      }
    } catch (err) {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`mcptape: upstream error: ${(err as Error).message}\n`);
    }
  });

  const url = await listen(server, opts.port ?? 0, opts.host ?? "127.0.0.1", upstream.pathname);
  return {
    url,
    server,
    close: async () => {
      await closeServer(server);
      await rec.save(opts.cassettePath);
    },
  };
}

export interface HttpReplayOptions extends SessionOptions {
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

  const server = createServer(async (req, res) => {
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
    for (const r of replies) r.before.forEach(event);
    if (delay) await sleep(delay);
    for (const r of replies) {
      event(r.response);
      r.after.forEach(event);
    }
    res.end();
  });

  const url = await listen(server, opts.port ?? 0, opts.host ?? "127.0.0.1", opts.path ?? "/mcp");
  return { url, server, close: () => closeServer(server), report: () => session.report() };
}

/** Incremental parser for text/event-stream; calls `onData` with each event's joined data lines. */
export class SseParser {
  private buf = "";
  private data: string[] = [];
  private readonly onData: (data: string) => void;

  constructor(onData: (data: string) => void) {
    this.onData = onData;
  }

  push(text: string): void {
    this.buf += text;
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

function forwardHeaders(h: IncomingMessage["headers"]): Headers {
  const out = new Headers();
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || HOP_BY_HOP.has(k)) continue;
    out.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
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

