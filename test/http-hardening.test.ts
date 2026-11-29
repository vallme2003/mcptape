import assert from "node:assert/strict";
import { createServer, request, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { interactions, readCassette, type Cassette } from "../src/cassette.ts";
import { recordHttp, replayHttp, SseParser, type HttpRecordOptions } from "../src/http.ts";
import { tempPath } from "./helpers.ts";

const JSON_TYPE = { "content-type": "application/json" };
const rpc = (id: number, method: string, params?: unknown) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const post = (url: string, body: string, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { ...JSON_TYPE, accept: "application/json, text/event-stream", ...headers }, body });

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { port, url: `http://127.0.0.1:${port}/mcp`, stop: () => (server.closeAllConnections(), server.close()) };
}

async function recording(handler: RequestListener, use: (url: string) => Promise<void>, opts: Partial<HttpRecordOptions> = {}, query = ""): Promise<Cassette> {
  const up = await serve(handler);
  const path = await tempPath();
  const h = await recordHttp({ cassettePath: path, upstream: up.url + query, ...opts });
  try {
    await use(h.url);
  } finally {
    await h.close();
    up.stop();
  }
  return readCassette(path);
}

/** Send exactly this request target and these headers, which fetch() would normalize. */
function raw(url: string, path: string, headers: Record<string, string> = {}): Promise<number> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const r = request({ host: u.hostname, port: u.port, path, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode!));
    });
    r.on("error", reject);
    r.end();
  });
}

const OK: RequestListener = (_q, s) => void s.writeHead(200, JSON_TYPE).end('{"jsonrpc":"2.0","id":1,"result":{}}');

test("request targets can't leave the upstream host or carry credentials elsewhere", async () => {
  let leaked = 0;
  const other = await serve((_q, s) => (leaked++, void s.end()));
  const seen: string[] = [];
  await recording(
    (q, s) => (seen.push(q.url!), OK(q, s)),
    async (url) => {
      const auth = { authorization: "Bearer dummy" };
      for (const p of [`//127.0.0.1:${other.port}/x`, `/\\127.0.0.1:${other.port}/x`, `/a/..//127.0.0.1:${other.port}/x`]) await raw(url, p, auth);
      assert.equal(await raw(url, `http://127.0.0.1:${other.port}/x`, auth), 400);
    },
  );
  other.stop();
  assert.equal(leaked, 0);
  assert.equal(seen.length, 3, "the rest went to the upstream, as paths");
});

test("foreign Origin and Host headers are refused by record and replay", async () => {
  let reached = 0;
  const check = async (url: string) => {
    assert.equal((await post(url, rpc(1, "ping"), { origin: "https://evil.example" })).status, 403);
    assert.equal((await post(url, rpc(1, "ping"), { origin: "null" })).status, 403);
    assert.equal(await raw(url, "/mcp", { host: "evil.example" }), 403);
    assert.equal((await post(url, rpc(1, "ping"), { origin: "http://localhost:6274" })).status, 200);
    assert.equal((await post(url, rpc(1, "ping"), { origin: "https://ok.example" })).status, 200);
    assert.equal((await post(url, rpc(1, "ping"))).status, 200);
  };
  const allowedOrigins = ["https://ok.example"];
  const cassette = await recording((q, s) => (reached++, OK(q, s)), check, { allowedOrigins });
  assert.equal(reached, 3, "refused requests never reach the upstream");
  const h = await replayHttp(cassette, { allowedOrigins });
  try {
    await check(h.url);
  } finally {
    await h.close();
  }
});

test("compressed responses reach the client intact and are recorded", async () => {
  const cassette = await recording(
    (_q, s) => void s.writeHead(200, { ...JSON_TYPE, "content-encoding": "gzip" }).end(gzipSync('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}')),
    async (url) => assert.deepEqual(((await (await post(url, rpc(1, "ping"))).json()) as { result: unknown }).result, { ok: true }),
  );
  assert.deepEqual(interactions(cassette)[0].response.result, { ok: true });
});

test("clients reusing an id at the same time are recorded separately", async () => {
  const cassette = await recording(
    async (q, s) => {
      let b = "";
      for await (const c of q) b += c;
      const { name } = JSON.parse(b).params;
      await sleep(name === "slow" ? 200 : 20);
      s.writeHead(200, { "content-type": "text/event-stream" });
      s.write(`data: {"jsonrpc":"2.0","method":"notifications/message","params":{"for":"${name}"}}\n\n`);
      s.end(`data: {"jsonrpc":"2.0","id":1,"result":{"for":"${name}"}}\n\n`);
    },
    async (url) => void (await Promise.all(["slow", "fast"].map(async (name) => (await post(url, rpc(1, "tools/call", { name }))).text()))),
  );
  const got = interactions(cassette).map((i) => [
    (i.params as { name: string }).name,
    (i.response.result as { for: string }).for,
    (i.during[0].params as { for: string }).for,
  ]);
  assert.deepEqual(got.sort(), [["fast", "fast", "fast"], ["slow", "slow", "slow"]]);
});

test("multi-byte characters split across chunks are recorded intact", async () => {
  for (const type of ["text/event-stream", "application/json"]) {
    const msg = '{"jsonrpc":"2.0","id":1,"result":{"t":"café 🎙"}}';
    const bytes = Buffer.from(type === "application/json" ? msg : `data: ${msg}\n\n`);
    const cassette = await recording(
      async (_q, s) => {
        s.writeHead(200, { "content-type": type });
        for (const b of bytes) {
          s.write(Buffer.from([b]));
          if (b > 127) await sleep(15);
        }
        s.end();
      },
      async (url) => void (await (await post(url, rpc(1, "ping"))).text()),
    );
    assert.deepEqual(interactions(cassette)[0].response.result, { t: "café 🎙" }, type);
  }
});

test("a CRLF split across chunks doesn't end an SSE event early", () => {
  const got: string[] = [];
  const p = new SseParser((d) => got.push(d));
  for (const c of "data: one\r\ndata: two\r\n\r\n") p.push(c);
  assert.deepEqual(got, ["one\ntwo"]);
});

const asking: Cassette = {
  mcptape: "0.2",
  recordedAt: "",
  server: {},
  events: [
    { t: 0, dir: "c2s", msg: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask" } } },
    { t: 1, dir: "s2c", msg: { jsonrpc: "2.0", id: "s1", method: "sampling/createMessage", params: {} } },
    { t: 2, dir: "s2c", msg: { jsonrpc: "2.0", id: 1, result: { done: true } } },
  ],
};

test("HTTP replay waits for the client's answer to a server request", async () => {
  const h = await replayHttp(asking);
  try {
    const res = await post(h.url, rpc(7, "tools/call", { name: "ask" }));
    const got: { id: string | number; method?: string }[] = [];
    const parser = new SseParser((d) => got.push(JSON.parse(d)));
    const reading = (async () => {
      const utf8 = new TextDecoder();
      for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) parser.push(utf8.decode(c, { stream: true }));
    })();
    await sleep(200);
    assert.deepEqual(got.map((m) => m.method ?? m.id), ["sampling/createMessage"], "no result before the answer");
    const ack = await post(h.url, JSON.stringify({ jsonrpc: "2.0", id: got[0].id, result: {} }));
    assert.equal(ack.status, 202);
    await reading;
    assert.equal(got.at(-1)!.id, 7);
  } finally {
    await h.close();
  }
});

test("HTTP replay gives up waiting after the timeout", async () => {
  const h = await replayHttp(asking, { serverRequestTimeoutMs: 50 });
  try {
    assert.match(await (await post(h.url, rpc(1, "tools/call", { name: "ask" }))).text(), /"done":true/);
  } finally {
    await h.close();
  }
});

test("a client that disconnects also ends the upstream request", async () => {
  let closed = false;
  await recording(
    (_q, s) => {
      s.on("close", () => (closed = true));
      s.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
    },
    async (url) => {
      const ac = new AbortController();
      await fetch(url, { signal: ac.signal });
      ac.abort();
      for (let i = 0; i < 100 && !closed; i++) await sleep(20);
      assert.ok(closed);
    },
  );
});

test("the recorded server URL leaves out the query, which is still forwarded", async () => {
  let seen = "";
  const cassette = await recording((q, s) => ((seen = q.url!), OK(q, s)), async (url) => void (await post(url, rpc(1, "ping"))), {}, "?key=abc");
  assert.equal(seen, "/mcp?key=abc");
  assert.ok(!cassette.server.url!.includes("abc"));
});
