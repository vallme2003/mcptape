import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonical, interactions, readCassette, type Cassette, type JsonRpcMessage } from "../src/cassette.ts";
import { diffCassettes } from "../src/diff.ts";
import { record } from "../src/record.ts";
import { NO_RECORDING, replay } from "../src/replay.ts";
import { onLines } from "../src/lines.ts";

const SERVER = fileURLToPath(new URL("./fixtures/server.mjs", import.meta.url));

const SESSION: JsonRpcMessage[] = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { jsonrpc: "2.0", id: 2, method: "tools/list" },
  { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "add", arguments: { a: 2, b: 3 } } },
  { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "now", arguments: {} } },
];

/** Feed `messages` to a stdio peer one at a time, waiting for each reply. */
async function drive(
  start: (input: PassThrough, output: PassThrough) => Promise<unknown>,
  messages: JsonRpcMessage[],
): Promise<JsonRpcMessage[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: JsonRpcMessage[] = [];
  let wake: (() => void) | undefined;
  onLines(output, (line) => {
    replies.push(JSON.parse(line));
    wake?.();
  });
  const done = start(input, output);
  for (const m of messages) {
    const want = replies.length + 1;
    input.write(JSON.stringify(m) + "\n");
    if (m.id !== undefined) {
      while (replies.length < want) await new Promise<void>((r) => (wake = r));
    }
  }
  input.end();
  await done;
  return replies;
}

async function recordSession(env: NodeJS.ProcessEnv = {}): Promise<{ path: string; replies: JsonRpcMessage[] }> {
  const dir = await mkdtemp(join(tmpdir(), "mcptape-"));
  const path = join(dir, "session.json");
  Object.assign(process.env, env);
  try {
    const replies = await drive(
      (input, output) => record({ cassettePath: path, command: [process.execPath, SERVER], input, output }),
      SESSION,
    );
    return { path, replies };
  } finally {
    for (const k of Object.keys(env)) delete process.env[k];
  }
}

test("record passes traffic through and captures both directions", async () => {
  const { path, replies } = await recordSession();
  assert.equal(replies.length, 4);
  assert.deepEqual(replies[2].result, { content: [{ type: "text", text: "5" }] });

  const cassette = await readCassette(path);
  assert.equal(cassette.events.filter((e) => e.dir === "c2s").length, 5);
  assert.equal(cassette.events.filter((e) => e.dir === "s2c").length, 4);
  assert.deepEqual(
    interactions(cassette).map((i) => i.method),
    ["initialize", "tools/list", "tools/call", "tools/call"],
  );
});

test("replay answers with recorded responses, even for nondeterministic tools", async () => {
  const { path, replies: live } = await recordSession();
  const cassette = await readCassette(path);

  const differentClient = structuredClone(SESSION);
  (differentClient[0].params as { clientInfo: unknown }).clientInfo = { name: "other", version: "9" };
  differentClient.forEach((m) => typeof m.id === "number" && (m.id += 100));

  const replayed = await drive((input, output) => replay(cassette, { input, output }), differentClient);
  assert.deepEqual(replayed.map((r) => r.id), [101, 102, 103, 104]);
  assert.deepEqual(
    replayed.map((r) => r.result),
    live.map((r) => r.result),
  );
});

test("replay ignores _meta and key order when matching", async () => {
  const { path } = await recordSession();
  const cassette = await readCassette(path);
  const [reply] = await drive((input, output) => replay(cassette, { input, output }), [
    { jsonrpc: "2.0", id: 9, method: "tools/call", params: { arguments: { b: 3, a: 2 }, name: "add", _meta: { progressToken: "x" } } },
  ]);
  assert.deepEqual(reply.result, { content: [{ type: "text", text: "5" }] });
});

test("replay returns an error for requests it never saw", async () => {
  const { path } = await recordSession();
  const cassette = await readCassette(path);
  const [reply] = await drive((input, output) => replay(cassette, { input, output }), [
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "add", arguments: { a: 1, b: 1 } } },
  ]);
  assert.equal(reply.error?.code, NO_RECORDING);
});

test("diff is empty for the same behaviour and reports a changed result", async () => {
  const a = await readCassette((await recordSession()).path);
  const b = await readCassette((await recordSession({ BUGGY: "1" })).path);

  assert.deepEqual(diffCassettes(a, a), []);
  const changes = diffCassettes(a, b).filter((ch) => ch.kind !== "changed" || ch.before.name !== "now");
  assert.equal(changes.length, 1);
  assert.equal(changes[0].kind, "changed");
});

test("diff aligns inserted calls instead of marking everything changed", () => {
  const ev = (id: number, name: string, out: string) => [
    { t: 0, dir: "c2s" as const, msg: { jsonrpc: "2.0" as const, id, method: "tools/call", params: { name, arguments: {} } } },
    { t: 1, dir: "s2c" as const, msg: { jsonrpc: "2.0" as const, id, result: out } },
  ];
  const tape = (...calls: [string, string][]): Cassette => ({
    mcptape: "0.1",
    recordedAt: "",
    server: { command: [] },
    events: calls.flatMap(([n, o], i) => ev(i, n, o)),
  });
  const changes = diffCassettes(tape(["a", "1"], ["c", "3"]), tape(["a", "1"], ["b", "2"], ["c", "3"]));
  assert.deepEqual(changes.map((c) => c.kind), ["added"]);
});

test("canonical sorts keys and drops _meta", () => {
  assert.equal(canonical({ b: 1, a: { _meta: 1, z: [{ y: 1, x: 2 }] } }), '{"a":{"z":[{"x":2,"y":1}]},"b":1}');
});
