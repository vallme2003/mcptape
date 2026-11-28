import assert from "node:assert/strict";
import { test } from "node:test";
import type { Cassette, TapeEvent } from "../src/cassette.ts";
import { diffCassettes, formatChanges, formatMarkdown } from "../src/diff.ts";
import { formatSummary, summarize } from "../src/inspect.ts";

type Spec = [method: string, params: unknown, result: unknown];

function tape(...specs: Spec[]): Cassette {
  const events: TapeEvent[] = specs.flatMap(([method, params, result], i) => [
    { t: i * 10, dir: "c2s" as const, msg: { jsonrpc: "2.0" as const, id: i, method, params } },
    { t: i * 10 + 5, dir: "s2c" as const, msg: { jsonrpc: "2.0" as const, id: i, result } },
  ]);
  return { mcptape: "0.2", recordedAt: "2026-01-01T00:00:00Z", server: { command: ["x"] }, events };
}

const tool = (name: string, args: unknown, text: unknown): Spec => [
  "tools/call",
  { name, arguments: args },
  { content: [{ type: "text", text }] },
];

test("identical runs have no differences", () => {
  const a = tape(tool("add", { a: 1 }, "1"));
  assert.deepEqual(diffCassettes(a, a), []);
  assert.equal(formatChanges([]), "No differences.\n");
});

test("inserted calls are aligned, not reported as a cascade of changes", () => {
  const a = tape(tool("a", {}, "1"), tool("c", {}, "3"));
  const b = tape(tool("a", {}, "1"), tool("b", {}, "2"), tool("c", {}, "3"));
  assert.deepEqual(diffCassettes(a, b).map((c) => c.kind), ["added"]);
  assert.deepEqual(diffCassettes(b, a).map((c) => c.kind), ["removed"]);
});

test("changed outcomes are reported with both sides", () => {
  const changes = diffCassettes(tape(tool("add", { a: 1 }, "1")), tape(tool("add", { a: 1 }, "2")));
  assert.equal(changes.length, 1);
  assert.match(formatChanges(changes), /~ add\(\{"a":1\}\)\n {4}before: .*"1".*\n {4}after: {2}.*"2"/);
});

test("a call whose arguments changed is one change, not a removal plus an addition", () => {
  const a = tape(tool("x", {}, "0"), tool("sum", { a: 2, b: 40 }, "42"), tool("z", {}, "9"));
  const b = tape(tool("x", {}, "0"), tool("sum", { a: 2, b: 41 }, "43"), tool("z", {}, "9"));
  const changes = diffCassettes(a, b);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].kind, "changed");
  assert.ok(changes[0].kind === "changed" && changes[0].argsChanged);
  assert.match(
    formatChanges(changes),
    /~ sum arguments changed\n {4}before: \{"a":2,"b":40\}\n {4}after: {2}\{"a":2,"b":41\}\n {4}result before: .*"42".*\n {4}result after: {2}.*"43"/,
  );
});

test("argument pairing is order-independent and only pairs the same tool", () => {
  // Additions can come before removals in a block; each call must appear exactly once.
  const a = tape(tool("keep", {}, "k"), tool("p", { v: 1 }, "1"), tool("q", {}, "q"));
  const b = tape(tool("keep", {}, "k"), tool("r", {}, "r"), tool("p", { v: 2 }, "1"));
  const changes = diffCassettes(a, b);
  const kinds = changes.map((c) => (c.kind === "changed" ? `~${c.before.name}` : `${c.kind === "added" ? "+" : "-"}${c.call.name}`));
  assert.deepEqual(kinds.sort(), ["+r", "-q", "~p"]);
  const p = changes.find((c) => c.kind === "changed")!;
  assert.ok(p.kind === "changed" && p.argsChanged);
  assert.doesNotMatch(formatChanges([p]), /result before/, "same result, so only the arguments are shown");
});

test("--ignore paths and --ignore-tool remove expected noise", () => {
  const a = tape(tool("now", {}, "100"), tool("get", { id: 1 }, { at: 1, v: "x" }));
  const b = tape(tool("now", {}, "200"), tool("get", { id: 1 }, { at: 2, v: "x" }));
  assert.equal(diffCassettes(a, b).length, 2);
  assert.deepEqual(diffCassettes(a, b, { ignoreTools: ["now"], ignorePaths: ["content.*.text.at"] }), []);
});

test("tools/call only by default; --all covers other methods", () => {
  const a = tape(["resources/read", { uri: "file:///a" }, { contents: [{ text: "1" }] }]);
  const b = tape(["resources/read", { uri: "file:///a" }, { contents: [{ text: "2" }] }]);
  assert.deepEqual(diffCassettes(a, b), []);
  const all = diffCassettes(a, b, { all: true });
  assert.equal(all.length, 1);
  assert.match(formatChanges(all), /resources\/read file:\/\/\/a/);
});

test("markdown output is a table that escapes pipes", () => {
  const md = formatMarkdown(
    diffCassettes(tape(tool("q", { s: "a|b" }, "1")), tape(tool("q", { s: "a|b" }, "2"), tool("z", {}, "")),
    ),
    "golden.json",
    "latest.json",
  );
  assert.match(md, /### mcptape: `golden.json` → `latest.json`/);
  assert.match(md, /1 changed, 1 added, 0 removed/);
  assert.match(md, /a\\\|b/);
  assert.match(formatMarkdown([], "a", "b"), /No differences/);
});

test("inspect summarizes methods, tools, errors and latency", () => {
  const c = tape(
    ["initialize", {}, { protocolVersion: "2025-06-18", serverInfo: { name: "fx", version: "2" } }],
    tool("add", {}, "1"),
    tool("add", {}, "2"),
    ["tools/call", { name: "bad" }, { content: [], isError: true }],
  );
  const s = summarize(c);
  assert.equal(s.serverInfo?.name, "fx");
  assert.deepEqual(s.tools, [
    { name: "add", count: 2, errors: 0 },
    { name: "bad", count: 1, errors: 1 },
  ]);
  assert.equal(s.methods.find((m) => m.method === "tools/call")?.count, 3);
  const text = formatSummary(s);
  assert.match(text, /fx 2 {2}\(protocol 2025-06-18, stdio\)/);
  assert.match(text, /redaction: OFF/);
});
