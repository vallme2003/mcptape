import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { CLI, SERVER, tempPath } from "./helpers.ts";

function run(args: string[], stdin = "", env: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--no-warnings", CLI, ...args], { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    p.stdin.end(stdin);
  });
}

const lines = (...m: object[]) => m.map((x) => JSON.stringify(x)).join("\n") + "\n";
const SESSION = lines(
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } },
  { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "add", arguments: { a: 2, b: 2 } } },
);
const server = ["--", process.execPath, SERVER];

test("auto records when the cassette is missing and replays once it exists", async () => {
  const path = await tempPath();
  const first = await run(["auto", path, ...server], SESSION);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, /recording/);
  assert.ok(existsSync(path));

  const second = await run(["auto", path, "--strict", ...server], SESSION, { BUGGY: "1" });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /"text":"4"/, "replayed, so the buggy server was never started");

  const forced = await run(["auto", path, ...server], SESSION, { MCPTAPE_MODE: "record", BUGGY: "1" });
  assert.match(forced.stdout, /"text":"5"/);
});

test("replay --strict exits 3 when recordings go unused", async () => {
  const path = await tempPath();
  await run(["record", path, ...server], SESSION);
  const onlyInit = SESSION.split("\n")[0] + "\n";
  const r = await run(["replay", path, "--strict"], onlyInit);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /1 unused/);
});

test("diff exits 1 on differences and supports --markdown and --json", async () => {
  const a = await tempPath("a.json");
  const b = await tempPath("b.json");
  await run(["record", a, ...server], SESSION);
  await run(["record", b, ...server], SESSION, { BUGGY: "1" });
  assert.equal((await run(["diff", a, a])).code, 0);
  const text = await run(["diff", a, b]);
  assert.equal(text.code, 1);
  assert.match(text.stdout, /~ add/);
  assert.match((await run(["diff", a, b, "--markdown"])).stdout, /\| ✏️ \|/);
  assert.equal(JSON.parse((await run(["diff", a, b, "--json"])).stdout)[0].kind, "changed");
});

test("redact rewrites an existing unredacted cassette", async () => {
  const path = await tempPath();
  await run(["record", path, "--no-redact", ...server], SESSION);
  const c = JSON.parse(await readFile(path, "utf8"));
  c.events[1].msg.params.arguments.note = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  await writeFile(path, JSON.stringify(c));
  const r = await run(["redact", path]);
  assert.equal(r.code, 0, r.stderr);
  const after = await readFile(path, "utf8");
  assert.ok(!after.includes("ghp_abc"));
  assert.match((await run(["inspect", path])).stdout, /redaction: on/);
});

test("inspect prints a summary", async () => {
  const path = await tempPath();
  await run(["record", path, ...server], SESSION);
  const r = await run(["inspect", path]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /fixture 1\.0\.0/);
  assert.match(r.stdout, /add\s+1\s+0/);
});

test("usage errors exit 2 with a message", async () => {
  for (const args of [[], ["nope"], ["record"], ["diff", "x"], ["replay", "a", "--bogus"]]) {
    const r = await run(args);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, /mcptape: /);
  }
  const missing = await run(["replay", "/nonexistent/x.json"]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /cannot read cassette/);
});
