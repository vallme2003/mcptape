import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { interactions, readCassette, timeline, type Cassette, type JsonRpcMessage, type TapeEvent } from "../src/cassette.ts";
import { diffCassettes } from "../src/diff.ts";
import { recordHttp, replayHttp, SseParser } from "../src/http.ts";
import { summarize } from "../src/inspect.ts";
import { record } from "../src/record.ts";
import { replay } from "../src/replay.ts";
import { formatReport, ReplaySession } from "../src/session.ts";
import { drive, tempPath } from "./helpers.ts";

const V = "2026-07-28";
const meta = (extra = {}) => ({ "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {}, ...extra });
const SUB = "io.modelcontextprotocol/subscriptionId";
type Msg = Partial<JsonRpcMessage>;
const c = (m: Msg, at: Partial<TapeEvent> = {}): TapeEvent => ({ t: 0, dir: "c2s", ...at, msg: { jsonrpc: "2.0", ...m } });
const s = (m: Msg, at: Partial<TapeEvent> = {}): TapeEvent => ({ t: 0, dir: "s2c", ...at, msg: { jsonrpc: "2.0", ...m } });
const tape = (...events: TapeEvent[]): Cassette => ({ mcptape: "0.4", recordedAt: "", server: {}, events });
const req = (id: number | string, method: string, params: unknown = {}): JsonRpcMessage => ({ jsonrpc: "2.0", id, method, params });
const call = (id: number, name: string, m: object | null = meta()) => ({ id, method: "tools/call", params: { name, ...(m ? { _meta: m } : {}) } });
const modernTape = tape(c(call(1, "a")), s({ id: 1, result: { resultType: "complete", content: [], _meta: { "io.modelcontextprotocol/serverInfo": { name: "srv", version: "3" } } } }));

test("progress carries the new client's token, and is dropped if it asked for none", () => {
  const cas = tape(
    c(call(1, "slow", { progressToken: "old" })),
    s({ method: "notifications/progress", params: { progressToken: "old", progress: 1 } }),
    s({ id: 1, result: {} }),
  );
  const asked = new ReplaySession(cas).handle(req(5, "tools/call", { name: "slow", _meta: { progressToken: "new" } }))!;
  assert.equal((asked.before[0].params as { progressToken: string }).progressToken, "new");
  assert.deepEqual(new ReplaySession(cas).handle(req(5, "tools/call", { name: "slow" }))!.before, []);
});

test("progress goes to the request whose token it carries, not just the latest", () => {
  const [a, b] = interactions(tape(
    c(call(1, "a", { progressToken: "A" })),
    c(call(2, "b", { progressToken: "B" })),
    s({ method: "notifications/progress", params: { progressToken: "A" } }),
    s({ id: 2, result: {} }),
    s({ id: 1, result: {} }),
  ));
  assert.equal(a.during.length, 1);
  assert.equal(b.during.length, 0);
});

test("requests are only answered from a recording of the same protocol era", () => {
  const old = tape(c(call(1, "a", null)), s({ id: 1, result: { content: [] } }));
  assert.equal(new ReplaySession(old).handle(req(1, "tools/call", { name: "a", _meta: meta() }))!.matched, false);
  assert.equal(new ReplaySession(modernTape).handle(req(1, "tools/call", { name: "a" }))!.matched, false);
});

test("era probes are answered as that server would, and don't count as unmatched", () => {
  const old = new ReplaySession(tape(c(req(0, "initialize")), s({ id: 0, result: {} })));
  assert.equal(old.handle(req("p", "server/discover", { _meta: meta() }))!.response!.error!.code, -32601);
  assert.equal(old.report().unmatched.length, 0);

  const modern = new ReplaySession(modernTape);
  const d = modern.handle(req("p", "server/discover", { _meta: meta() }))!.response!.result as Record<string, unknown>;
  assert.deepEqual(d.supportedVersions, [V]);
  assert.deepEqual(d.capabilities, { tools: {} });
  assert.equal((d._meta as Record<string, { name: string }>)["io.modelcontextprotocol/serverInfo"].name, "srv");
  const init = modern.handle(req(1, "initialize", { protocolVersion: "2025-11-25" }))!.response!.error!;
  assert.deepEqual([init.code, init.data], [-32022, { supported: [V] }]);
});

test("a recorded discovery answer wins over a derived one", () => {
  const cas = tape(c(req("d", "server/discover", { _meta: meta() })), s({ id: "d", result: { supportedVersions: ["x"] } }), ...modernTape.events);
  const r = new ReplaySession(cas).handle(req(9, "server/discover", { _meta: meta({ other: 1 }) }))!;
  assert.deepEqual(r.response!.result, { supportedVersions: ["x"] });
});

test("multi round-trip requests replay even when the client's answers differ", () => {
  const ask = { name: "ask" };
  const cas = tape(
    c(req(1, "tools/call", { ...ask, _meta: meta() })),
    s({ id: 1, result: { resultType: "input_required", inputRequests: { q: {} }, requestState: "S1" } }),
    c(req(2, "tools/call", { ...ask, inputResponses: { q: { text: "one" } }, requestState: "S1", _meta: meta() })),
    s({ id: 2, result: { resultType: "complete", content: ["done"] } }),
  );
  const session = new ReplaySession(cas);
  assert.equal((session.handle(req(7, "tools/call", { ...ask, _meta: meta() }))!.response!.result as { requestState: string }).requestState, "S1");
  const retry = session.handle(req(8, "tools/call", { ...ask, inputResponses: { q: { text: "TWO" } }, requestState: "S1", _meta: meta() }))!;
  assert.deepEqual(retry.response!.result, { resultType: "complete", content: ["done"] });

  const other = structuredClone(cas);
  (other.events[1].msg.result as { requestState: string }).requestState = "S2";
  assert.deepEqual(diffCassettes(cas, other), [], "requestState is different every run");
});

const subTape = tape(
  c(req("L", "subscriptions/listen", { notifications: { toolsListChanged: true }, _meta: meta() })),
  s({ method: "notifications/subscriptions/acknowledged", params: { notifications: { toolsListChanged: true }, _meta: { [SUB]: "L" } } }),
  c(call(1, "other")),
  s({ id: 1, result: { resultType: "complete" } }),
  c(call(2, "change")),
  s({ method: "notifications/tools/list_changed", params: { _meta: { [SUB]: "L" } } }),
  s({ id: 2, result: { resultType: "complete" } }),
);

test("subscriptions: acknowledged at once, then each change after the call that caused it", () => {
  const t = timeline(subTape);
  assert.equal(t.subscriptions[0].events.length, 2);
  assert.deepEqual(t.interactions.map((i) => i.during.length), [0, 0], "changes aren't mistaken for part of a call");

  const session = new ReplaySession(subTape);
  const got: JsonRpcMessage[] = [];
  const stop = session.handle(req(40, "subscriptions/listen", { notifications: { toolsListChanged: true }, _meta: meta() }))!.subscribe!((m) => got.push(m));
  assert.deepEqual(got.map((m) => m.method), ["notifications/subscriptions/acknowledged"]);
  const r = session.handle(req(41, "tools/call", { name: "other", _meta: meta() }))!;
  r.sent();
  assert.equal(got.length, 1);
  session.handle(req(42, "tools/call", { name: "change", _meta: meta() }))!.sent();
  assert.equal(got.at(-1)!.method, "notifications/tools/list_changed");
  assert.ok(got.every((m) => (m.params as { _meta: Record<string, unknown> })._meta[SUB] === 40), "under the new client's id");
  stop();
});

test("subscriptions work over stdio and HTTP without blocking other requests", async () => {
  const listen = req(10, "subscriptions/listen", { notifications: { toolsListChanged: true }, _meta: meta() });
  const change = req(11, "tools/call", { name: "change", _meta: meta() });
  const got: JsonRpcMessage[] = [];
  const { received } = await drive(
    async (input, output) => {
      const done = replay(subTape, { input, output });
      input.write(JSON.stringify(listen) + "\n");
      await done;
    },
    [change],
  );
  assert.deepEqual(received.map((m) => m.method ?? m.id).sort(), ["notifications/subscriptions/acknowledged", "notifications/tools/list_changed", 11].sort());

  const h = await replayHttp(subTape);
  try {
    const post = (b: unknown) => fetch(h.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    const res = await post(listen);
    const p = new SseParser((d) => got.push(JSON.parse(d)));
    const reader = res.body!.getReader();
    const utf8 = new TextDecoder();
    const until = async (n: number) => {
      while (got.length < n) p.push(utf8.decode((await reader.read()).value, { stream: true }));
    };
    await until(1);
    await (await post(change)).text();
    await until(2);
    assert.equal(got[1].method, "notifications/tools/list_changed");
    await reader.cancel();
    assert.equal((await fetch(h.url)).status, 405, "2026-07-28 has no GET stream");
  } finally {
    await h.close();
  }
});

test("a request the recorded client cancelled gets no answer, over stdio too", async () => {
  const cas = tape(c(call(1, "long", null)), c({ method: "notifications/cancelled", params: { requestId: 1 } }), c(call(2, "b", null)), s({ id: 2, result: {} }));
  const { received } = await drive(
    async (input, output) => {
      const done = replay(cas, { input, output });
      input.write(JSON.stringify(req(5, "tools/call", { name: "long" })) + "\n");
      await done;
    },
    [req(6, "tools/call", { name: "b" })],
  );
  assert.deepEqual(received.map((m) => m.id), [6]);
});

test("pages are matched by cursor, and a first page never turns into a second", () => {
  const cas = tape(
    c(req(1, "tools/list")), s({ id: 1, result: { page: 1, nextCursor: "n" } }),
    c(req(2, "tools/list", { cursor: "n" })), s({ id: 2, result: { page: 2 } }),
  );
  const session = new ReplaySession(cas);
  const page = (params: unknown) => (session.handle({ jsonrpc: "2.0", id: 1, method: "tools/list", ...(params ? { params } : {}) })!.response!.result as { page: number }).page;
  assert.deepEqual([page(undefined), page({ cursor: "n" }), page({ _meta: { x: 1 } }), page({ extra: 1 })], [1, 2, 1, 1]);
});

test("a discovery probe in its own process doesn't become the cassette, and is kept with the session", async () => {
  const path = await tempPath();
  const server = `require("readline").createInterface({input:process.stdin}).on("line",l=>{const m=JSON.parse(l);console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{for:m.method}}))})`;
  const run = (m: JsonRpcMessage) =>
    drive((input, output) => record({ cassettePath: path, command: [process.execPath, "-e", server], input, output }), [m]);
  await run(req(0, "server/discover", { _meta: meta() }));
  assert.ok(!existsSync(path), "auto would replay this instead of recording");
  await run(req(0, "tools/call", { name: "a", _meta: meta() }));
  assert.deepEqual(interactions(await readCassette(path)).map((i) => i.method), ["server/discover", "tools/call"]);
  assert.ok(!existsSync(`${path}.probe`));
});

test("inspect understands sessions without a handshake", () => {
  const sum = summarize(modernTape);
  assert.equal(sum.protocolVersion, V);
  assert.equal(sum.serverInfo!.name, "srv");
  assert.match(formatReport(new ReplaySession(modernTape).report()), /1 unused/);
});

async function upstream(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stop: () => (server.closeAllConnections(), server.close()) };
}
const body = async (q: AsyncIterable<Buffer | string>) => {
  let b = "";
  for await (const x of q) b += x;
  return b;
};
const post = (url: string, m: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(m) });

/** Read SSE events from a response until `n` have arrived. */
async function events(res: Response, n: number): Promise<{ data: string; event?: string; id?: string }[]> {
  const got: { data: string; event?: string; id?: string }[] = [];
  const p = new SseParser((data, event, id) => got.push({ data, event, id }));
  const reader = res.body!.getReader();
  while (got.length < n) {
    const { value, done } = await reader.read();
    if (done) break;
    p.push(new TextDecoder().decode(value));
  }
  await reader.cancel();
  return got;
}

test("legacy HTTP+SSE: absolute endpoints stay on the proxy, and clients are told apart", async () => {
  const streams = new Map<string, import("node:http").ServerResponse>();
  let n = 0;
  const up = await upstream(async (q, res) => {
    if (q.method === "GET") {
      const id = String(++n);
      streams.set(id, res);
      res.writeHead(200, { "content-type": "text/event-stream" });
      // In pieces, to exercise the rewriting of a split event.
      for (const part of ["eve", `nt: endpoint\ndata: ${up.origin}/msg?s=${id}`, "\n", "\n"]) {
        res.write(part);
        await sleep(10);
      }
      return;
    }
    const m = JSON.parse(await body(q));
    res.writeHead(202).end();
    streams.get(new URL(q.url!, up.origin).searchParams.get("s")!)!.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { for: m.params.name } })}\n\n`);
  });
  const path = await tempPath();
  const h = await recordHttp({ cassettePath: path, upstream: `${up.origin}/sse` });
  const client = async (url: string, name: string) => {
    const res = await fetch(url);
    const reader = res.body!.getReader();
    const got: string[] = [];
    const p = new SseParser((d) => got.push(d));
    const until = async (k: number) => {
      while (got.length < k) p.push(new TextDecoder().decode((await reader.read()).value));
    };
    await until(1);
    assert.match(got[0], /^\//, "relative, so the client posts to the proxy");
    return async () => {
      assert.equal((await post(new URL(got[0], url).href, req(1, "tools/call", { name }))).status, 202);
      await until(2);
      await reader.cancel();
      return JSON.parse(got[1]).result.for;
    };
  };
  const [a, b] = [await client(h.url, "a"), await client(h.url, "b")];
  assert.deepEqual(await Promise.all([a(), b()]), ["a", "b"]);
  await h.close();
  up.stop();

  const cas = await readCassette(path);
  assert.equal(cas.transport, "sse");
  assert.deepEqual(interactions(cas).map((i) => [(i.params as { name: string }).name, (i.response.result as { for: string }).for]).sort(), [["a", "a"], ["b", "b"]]);
  const r = await replayHttp(cas);
  assert.match(r.url, /\/sse$/);
  assert.equal((await post(r.url, req(1, "initialize"))).status, 405, "so clients that try Streamable HTTP first fall back");
  assert.equal(await (await client(r.url, "b"))(), "b");
  await r.close();
});

test("a resumed stream is recorded once and stays with its request", async () => {
  const up = await upstream(async (q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "S" });
    const ev = (id: number, m: object) => `id: e${id}\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...m })}\n\n`;
    if (q.method === "POST") return void res.end(`id: e1\ndata: \n\n` + ev(2, { method: "notifications/message", params: { n: 1 } }));
    // Resends e2, which the client may or may not have seen, then finishes.
    res.end(ev(2, { method: "notifications/message", params: { n: 1 } }) + ev(3, { id: 1, result: { ok: true } }));
  });
  const path = await tempPath();
  const h = await recordHttp({ cassettePath: path, upstream: `${up.origin}/mcp` });
  await (await post(h.url, req(1, "tools/call", { name: "x" }), { "mcp-session-id": "S" })).text();
  await (await fetch(h.url, { headers: { "last-event-id": "e1", "mcp-session-id": "S" } })).text();
  await h.close();
  up.stop();
  const [it] = interactions(await readCassette(path));
  assert.deepEqual(it.response.result, { ok: true });
  assert.equal(it.during.length, 1);
});

test("replay: 2025-era streams can be resumed, even while waiting for the client", async () => {
  const cas = tape(c(req(0, "initialize")), s({ id: 0, result: {} }), c(call(1, "ask", null)), s({ id: "r", method: "sampling/createMessage", params: {} }), s({ id: 1, result: { done: 1 } }));
  const h = await replayHttp(cas);
  try {
    const [first] = await events(await post(h.url, req(1, "tools/call", { name: "ask" })), 1);
    const asked = JSON.parse(first.data);
    assert.equal(asked.method, "sampling/createMessage");
    await post(h.url, { jsonrpc: "2.0", id: asked.id, result: {} });
    const [rest] = await events(await fetch(h.url, { headers: { "last-event-id": first.id! } }), 1);
    assert.deepEqual(JSON.parse(rest.data).result, { done: 1 });
  } finally {
    await h.close();
  }
});

test("replay: unsolicited messages go on the GET stream when the client has one", async () => {
  const cas = tape(c(req(0, "initialize")), s({ id: 0, result: {} }), c(call(1, "x", null)), s({ id: 1, result: {} }), s({ method: "notifications/tools/list_changed" }));
  const h = await replayHttp(cas);
  try {
    const sid = (await post(h.url, req(0, "initialize"))).headers.get("mcp-session-id")!;
    const get = await fetch(h.url, { headers: { "mcp-session-id": sid } });
    const res = await post(h.url, req(1, "tools/call", { name: "x" }), { "mcp-session-id": sid });
    assert.match(res.headers.get("content-type")!, /json/);
    assert.equal(JSON.parse((await events(get, 1))[0].data).method, "notifications/tools/list_changed");
  } finally {
    await h.close();
  }
});

test("HTTP error statuses are recorded and replayed, which clients use to tell eras apart", async () => {
  const up = await upstream((_q, res) => void res.writeHead(400, { "content-type": "application/json" }).end('{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"no session"}}'));
  const path = await tempPath();
  const h = await recordHttp({ cassettePath: path, upstream: `${up.origin}/mcp` });
  await (await post(h.url, req("p", "server/discover", { _meta: meta() }))).text();
  await h.close();
  up.stop();
  const r = await replayHttp(await readCassette(path));
  const res = await post(r.url, req("p", "server/discover", { _meta: meta() }));
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as JsonRpcMessage).error!.code, -32000);
  await r.close();
});
