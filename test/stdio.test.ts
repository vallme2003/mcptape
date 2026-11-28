import assert from "node:assert/strict";
import { test } from "node:test";
import { canonical, interactions, readCassette, type JsonRpcMessage } from "../src/cassette.ts";
import { record } from "../src/record.ts";
import { NO_RECORDING, replay } from "../src/replay.ts";
import { call, drive, INIT, INITIALIZED, SERVER, tempPath, textOf } from "./helpers.ts";

async function recordSession(messages: JsonRpcMessage[], onServerRequest?: (m: JsonRpcMessage) => unknown) {
  const path = await tempPath();
  const t = await drive(
    (input, output) => record({ cassettePath: path, command: [process.execPath, SERVER], input, output }),
    messages,
    onServerRequest,
  );
  return { path, cassette: await readCassette(path), ...t };
}

const replayer = (cassette: Awaited<ReturnType<typeof readCassette>>, opts = {}) => {
  let report: Awaited<ReturnType<typeof replay>> | undefined;
  return {
    start: (input: NodeJS.ReadableStream, output: NodeJS.WritableStream) =>
      replay(cassette, { input: input as never, output: output as never, ...opts }).then((r) => (report = r)),
    report: () => report!,
  };
};

test("record passes traffic through unchanged and logs both directions", async () => {
  const { cassette, responses } = await recordSession([INIT, INITIALIZED, call("add", { a: 2, b: 3 })]);
  assert.equal(textOf(responses[1]), "5");
  assert.equal(cassette.transport, "stdio");
  assert.equal(cassette.events.filter((e) => e.dir === "c2s").length, 3);
  assert.equal(cassette.events.filter((e) => e.dir === "s2c").length, 2);
  assert.deepEqual(interactions(cassette).map((i) => i.method), ["initialize", "tools/call"]);
});

test("replay returns recorded results to a different client, even for nondeterministic tools", async () => {
  const { cassette, responses: live } = await recordSession([INIT, INITIALIZED, call("now"), call("add", { a: 1, b: 2 })]);
  const other = structuredClone(INIT);
  (other.params as { clientInfo: unknown }).clientInfo = { name: "other-client", version: "9" };
  const r = replayer(cassette);
  const { responses } = await drive(r.start, [other, INITIALIZED, call("now"), call("add", { a: 1, b: 2 })]);
  assert.deepEqual(responses.map((x) => x.result), live.map((x) => x.result));
  assert.equal(r.report().unmatched.length, 0);
});

test("replay matches regardless of key order and _meta", async () => {
  const { cassette } = await recordSession([INIT, call("add", { a: 2, b: 3 })]);
  const req: JsonRpcMessage = { jsonrpc: "2.0", id: 9, method: "tools/call", params: { arguments: { b: 3, a: 2 }, name: "add", _meta: { progressToken: "x" } } };
  const { responses } = await drive(replayer(cassette).start, [req]);
  assert.equal(textOf(responses[0]), "5");
});

test("repeated identical requests replay in recorded order, then repeat the last", async () => {
  const { cassette } = await recordSession([INIT, call("now"), call("now")]);
  const recorded = interactions(cassette).filter((i) => i.method === "tools/call").map((i) => canonical(i.response.result));
  const { responses } = await drive(replayer(cassette).start, [call("now"), call("now"), call("now")]);
  assert.deepEqual(responses.map((r) => canonical(r.result)), [recorded[0], recorded[1], recorded[1]]);
});

test("unrecorded requests get a JSON-RPC error and show up in the report", async () => {
  const { cassette } = await recordSession([INIT, call("add", { a: 1, b: 1 }), call("now")]);
  const r = replayer(cassette);
  const { responses } = await drive(r.start, [INIT, call("add", { a: 9, b: 9 })]);
  assert.equal(responses[1].error?.code, NO_RECORDING);
  const report = r.report();
  assert.equal(report.unmatched.length, 1);
  assert.deepEqual(report.unused.map((u) => (u.params as { name: string }).name).sort(), ["add", "now"]);
});

test("server-initiated sampling requests are replayed and wait for the client's answer", async () => {
  const { cassette, responses: live } = await recordSession(
    [INIT, INITIALIZED, call("ask", { q: "2+2?" })],
    () => ({ role: "assistant", content: { type: "text", text: "four" }, model: "m" }),
  );
  assert.equal(textOf(live[1]), "model said: four");
  assert.equal(interactions(cassette)[1].during[0].method, "sampling/createMessage");

  const seen: JsonRpcMessage[] = [];
  const { responses, received } = await drive(replayer(cassette).start, [INIT, INITIALIZED, call("ask", { q: "2+2?" })], (m) => {
    seen.push(m);
    return { role: "assistant", content: { type: "text", text: "whatever" }, model: "m" };
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "sampling/createMessage");
  assert.match(String(seen[0].id), /^mcptape-/);
  assert.equal(textOf(responses[1]), "model said: four", "the recorded result is returned, not one built from the new answer");
  assert.ok(received.indexOf(seen[0]) < received.indexOf(responses[1]), "server request arrives before the tool result");
});

test("progress notifications are replayed before the response", async () => {
  const { cassette } = await recordSession([INIT, call("slow", {}, { progressToken: "tok" })]);
  const { received } = await drive(replayer(cassette).start, [INIT, call("slow", {}, { progressToken: "tok" })]);
  const methods = received.slice(1).map((m) => m.method ?? "response");
  assert.deepEqual(methods, ["notifications/progress", "notifications/progress", "response"]);
});

test("record survives a server that exits immediately", async () => {
  const path = await tempPath();
  const code = await drive(
    (input, output) => record({ cassettePath: path, command: [process.execPath, "-e", "process.exit(3)"], input, output }),
    [],
  ).then(() => readCassette(path));
  assert.equal(code.events.length, 0);
});

test("record fails for a command that cannot be started", async () => {
  const path = await tempPath();
  let code: number | undefined;
  const run = drive(
    (input, output) =>
      record({ cassettePath: path, command: ["mcptape-no-such-binary"], input, output }).then((c) => (code = c)),
    [],
  );
  if (process.platform === "win32") {
    // Windows starts servers through cmd.exe (so `npx` and .cmd shims work), which reports a missing command as a non-zero exit.
    await run;
    assert.notEqual(code, 0);
  } else {
    await assert.rejects(run, /cannot start/);
  }
});
