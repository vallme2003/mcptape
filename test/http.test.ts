import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { readCassette, interactions, type JsonRpcMessage } from "../src/cassette.ts";
import { recordHttp, replayHttp, SseParser } from "../src/http.ts";
import { defaultConfig } from "../src/redact.ts";
import { tempPath } from "./helpers.ts";

/** A small Streamable HTTP MCP server: JSON for most calls, SSE for `slow`. */
async function upstream(): Promise<{ url: string; server: Server; seenAuth: string[] }> {
  const seenAuth: string[] = [];
  const server = createServer(async (req, res) => {
    seenAuth.push(String(req.headers.authorization ?? ""));
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const msg = JSON.parse(Buffer.concat(chunks).toString()) as JsonRpcMessage;
    if (msg.id === undefined) return void res.writeHead(202).end();
    const p = msg.params as { name?: string } | undefined;
    if (msg.method === "tools/call" && p?.name === "slow") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      // Split one event across writes to exercise the incremental parser.
      res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n`);
      res.write(`\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "slow done" }] } })}\n\n`);
      return void res.end();
    }
    const result =
      msg.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "http-fx", version: "1" } }
        : { content: [{ type: "text", text: `echo ${JSON.stringify(p)}` }] };
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "real-session" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, server, seenAuth };
}

async function post(url: string, msg: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(msg),
  });
  const type = res.headers.get("content-type") ?? "";
  const text = await res.text();
  const messages: JsonRpcMessage[] = [];
  if (type.includes("event-stream")) new SseParser((d) => messages.push(JSON.parse(d))).push(text);
  else if (text) messages.push(JSON.parse(text));
  return { status: res.status, headers: res.headers, messages };
}

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } };
const echo = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { x: 1 } } };
const slow = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "slow", arguments: {} } };

test("SSE parser handles split chunks, CRLF and multi-line data", () => {
  const got: string[] = [];
  const p = new SseParser((d) => got.push(d));
  p.push("event: message\r\nda");
  p.push("ta: one\r\ndata: two\r\n\r\n: comment\n\ndata:three\n\n");
  assert.deepEqual(got, ["one\ntwo", "three"]);
});

test("HTTP record proxies JSON and SSE, forwards headers, and never stores them", async () => {
  const up = await upstream();
  const path = await tempPath();
  const h = await recordHttp({ cassettePath: path, upstream: up.url, redaction: defaultConfig() });
  try {
    const auth = { authorization: "Bearer live-secret-token-123" };
    const r1 = await post(h.url, init, auth);
    assert.equal(r1.headers.get("mcp-session-id"), "real-session");
    await post(h.url, { jsonrpc: "2.0", method: "notifications/initialized" }, auth);
    const r2 = await post(h.url, echo, auth);
    assert.match(String((r2.messages[0].result as { content: { text: string }[] }).content[0].text), /echo/);
    const r3 = await post(h.url, slow, auth);
    assert.deepEqual(r3.messages.map((m) => m.method ?? "response"), ["notifications/progress", "response"]);
    assert.deepEqual(up.seenAuth.slice(0, 1), ["Bearer live-secret-token-123"]);
  } finally {
    await h.close();
    up.server.close();
  }
  const cassette = await readCassette(path);
  assert.equal(cassette.transport, "http");
  assert.ok(!JSON.stringify(cassette).includes("live-secret-token"));
  assert.deepEqual(interactions(cassette).map((i) => i.method), ["initialize", "tools/call", "tools/call"]);
  assert.equal(interactions(cassette)[2].during[0].method, "notifications/progress");
});

test("HTTP replay answers JSON, streams recorded notifications, and reports misses", async () => {
  const up = await upstream();
  const path = await tempPath();
  const rec = await recordHttp({ cassettePath: path, upstream: up.url });
  await post(rec.url, init);
  await post(rec.url, echo);
  await post(rec.url, slow);
  await rec.close();
  up.server.close();

  const h = await replayHttp(await readCassette(path));
  try {
    const r1 = await post(h.url, { ...init, id: 50 });
    assert.equal(r1.messages[0].id, 50);
    assert.ok(r1.headers.get("mcp-session-id"));
    const note = await post(h.url, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(note.status, 202);
    const r2 = await post(h.url, { ...echo, id: 51 });
    assert.equal(r2.headers.get("content-type"), "application/json");
    const r3 = await post(h.url, { ...slow, id: 52 });
    assert.deepEqual(r3.messages.map((m) => m.method ?? m.id), ["notifications/progress", 52]);
    const miss = await post(h.url, { ...echo, id: 53, params: { name: "echo", arguments: { x: 2 } } });
    assert.equal(miss.messages[0].error?.code, -32001);
    const batch = await post(h.url, [{ ...echo, id: 60 }, { ...echo, id: 61 }]);
    assert.deepEqual((batch.messages[0] as unknown as JsonRpcMessage[]).map((m) => m.id), [60, 61]);
    const stream = await fetch(h.url);
    assert.match(stream.headers.get("content-type")!, /event-stream/, "2025-era clients may open a GET stream");
    await stream.body!.cancel();
  } finally {
    await h.close();
  }
  assert.equal(h.report().unmatched.length, 1);
});
