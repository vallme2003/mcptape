import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { readCassette } from "../src/cassette.ts";
import { record } from "../src/record.ts";
import { customRule, defaultConfig, placeholder, redactCommand, Redactor } from "../src/redact.ts";
import { replay } from "../src/replay.ts";
import { call, drive, INIT, SERVER, tempPath, textOf } from "./helpers.ts";

const SAMPLES: [string, string][] = [
  ["anthropic-key", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz"],
  ["openai-key", "sk-proj-abcdefghijklmnopqrstuvwxyz0123"],
  ["github-token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
  ["github-token", "github_pat_11ABCDEFG0123456789_abcdefghijklmnop"],
  ["aws-access-key", "AKIAIOSFODNN7EXAMPLE"],
  ["slack-token", "xoxb-1234567890-abcdefghij"],
  ["google-api-key", "AIzaSyA1234567890abcdefghijklmnopqrstuv"],
  ["stripe-key", "sk_live_abcdefghijklmnop1234"],
  ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"],
];

test("built-in rules catch common secret formats", () => {
  const r = new Redactor(defaultConfig());
  for (const [label, secret] of SAMPLES) {
    const out = r.string(`value: ${secret} end`);
    assert.equal(out, `value: ${placeholder(label)} end`, label);
  }
});

test("bearer tokens keep the scheme, private keys are removed whole", () => {
  const r = new Redactor(defaultConfig());
  assert.equal(r.string("Authorization: Bearer abc.def-ghi_jkl123"), "Authorization: Bearer [REDACTED:bearer]");
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\ndef\n-----END RSA PRIVATE KEY-----";
  assert.equal(r.string(`k=${pem};`), "k=[REDACTED:private-key];");
});

test("ordinary text is left alone", () => {
  const r = new Redactor(defaultConfig());
  const text = "The task is to ask about skeletons and AKIA prefixes; Bearer short.";
  assert.equal(r.string(text), text);
});

test("env values and sensitive keys are redacted at any depth", () => {
  const r = new Redactor({ ...defaultConfig(), env: ["MY_TOKEN", "SHORT"] }, { MY_TOKEN: "hunter2-secret", SHORT: "ab" });
  const out = r.value({ a: ["x hunter2-secret y"], nested: { Password: "p@ss", password_hint: "ok" }, n: 5, s: "ab" });
  assert.deepEqual(out, {
    a: ["x [REDACTED:env:MY_TOKEN] y"],
    nested: { Password: "[REDACTED:key:Password]", password_hint: "ok" },
    n: 5,
    s: "ab",
  });
});

test("custom patterns are validated", () => {
  assert.throws(() => customRule("(", 0), /invalid --redact pattern/);
  const r = new Redactor({ rules: [customRule("acct-\\d+", 0)], env: [], keys: [] });
  assert.equal(r.string("acct-42"), "[REDACTED:custom-1]");
});

test("secrets never reach the cassette, and replay still matches requests that carry them", async () => {
  const path = await tempPath();
  const env = { ...process.env, FIXTURE_TOKEN: "tok-live-123456" };
  const redaction = { ...defaultConfig(), env: ["FIXTURE_TOKEN"] };
  const apiKey = "sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaa";
  const { responses: live } = await drive(
    (input, output) => record({ cassettePath: path, command: [process.execPath, SERVER], input, output, env, redaction }),
    [INIT, call("whoami", { apiKey })],
  );
  assert.equal(textOf(live[1]), `token=tok-live-123456 key=${apiKey}`, "the live client sees real values");

  const raw = await readFile(path, "utf8");
  assert.ok(!raw.includes("tok-live-123456"));
  assert.ok(!raw.includes(apiKey));
  assert.ok(raw.includes("[REDACTED:anthropic-key]"));

  const cassette = await readCassette(path);
  const { responses } = await drive(
    (input, output) => replay(cassette, { input, output, env: { FIXTURE_TOKEN: "tok-live-123456" } }),
    [INIT, call("whoami", { apiKey })],
  );
  assert.equal(textOf(responses[1]), "token=[REDACTED:env:FIXTURE_TOKEN] key=[REDACTED:anthropic-key]");
});

test("sensitive keys are redacted in JSON text, at any depth, leaving the rest as it was", () => {
  const r = new Redactor(defaultConfig());
  const value = 'a"b\\c\\"d\\\\';
  for (const v of [value, "", "\\", '"', "plain", "ünï 🎙"]) {
    let text = JSON.stringify({ a: 1, Password: v, note: 'say "password": no', api_key: v, z: [true] });
    let want = JSON.stringify({ a: 1, Password: "[REDACTED:key:Password]", note: 'say "password": no', api_key: "[REDACTED:key:api_key]", z: [true] });
    for (let depth = 0; depth < 4; depth++) {
      assert.equal(r.string(text), want, `depth ${depth}, value ${JSON.stringify(v)}`);
      assert.equal(r.string(want), want, "redacting twice changes nothing");
      text = JSON.stringify({ inner: text });
      want = JSON.stringify({ inner: want });
    }
  }
  assert.equal(r.string('{ "password" : "x", "n": 1 }'), '{ "password" : "[REDACTED:key:password]", "n": 1 }');
  assert.equal(r.string('{"password":"cut off'), '{"password":"[REDACTED:key:password]');
  assert.equal(r.string('{"password_hint":"ok","password":5}'), '{"password_hint":"ok","password":5}');
});

test("older cassettes keep the rules they were recorded with", () => {
  const { keysInText: _, ...old } = defaultConfig();
  assert.equal(new Redactor(old).string('{"password":"x"}'), '{"password":"x"}');
});

test("--redact-pii covers personal details with a recognizable form, and is off by default", () => {
  const text = "Ann <ann.lee+x@mail.example.co.uk>, +1 (415) 555-0132, from 203.0.113.9";
  assert.equal(new Redactor(defaultConfig()).string(text), text);
  const r = new Redactor(defaultConfig({ pii: true }));
  assert.equal(r.string(text), "Ann <[REDACTED:email]>, [REDACTED:phone], from [REDACTED:ip]");
  assert.equal(r.string('{"username":"annlee","id":7}'), '{"username":"[REDACTED:key:username]","id":7}');
  const fine = "1+1=2, 2026-11-29T10:00:00+0100, v1.2.3, 127.0.0.1:80, 1.2.3.4.5, @scope/pkg, +5";
  assert.equal(r.string(fine), fine);
});

test("redaction stays fast on large text", () => {
  const r = new Redactor(defaultConfig({ pii: true }));
  const started = Date.now();
  for (const unit of ["abcDEF123+/", "a.b-c_", "\\", '\\"', '"password":"', "1.", "+1 2", "-----BEGIN "]) r.string(unit.repeat(Math.ceil(400_000 / unit.length)));
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
});

test("secrets in the server's command line are redacted, ordinary arguments kept", () => {
  const X = "[REDACTED:argument]";
  const r = new Redactor(defaultConfig());
  const cmd = ["npx", "-y", "@scope/server-auth", "--token", "abc", "--api-key=def", "-p", "8080", "--password", "--verbose", "DB_PASSWORD=p w", "--header", "X-API-Key: ghi", "postgresql://me:pw@db.example/app", "https://h.example/mcp?key=jkl", "C:\\dir\\a.js", "/path/to/tokens"];
  const want = ["npx", "-y", "@scope/server-auth", "--token", X, `--api-key=${X}`, "-p", "8080", "--password", "--verbose", `DB_PASSWORD=${X}`, "--header", `X-API-Key: ${X}`, `postgresql://${X}@db.example/app`, `https://h.example/mcp?${X}`, "C:\\dir\\a.js", "/path/to/tokens"];
  assert.deepEqual(redactCommand(cmd, r), want);
  assert.deepEqual(redactCommand(want, r), want, "redacting twice changes nothing");
});

test("a value is checked against a named variable even under a sensitive key or in JSON text", () => {
  const cfg = { ...defaultConfig(), env: ["DB_PASSWORD", "PIN"] };
  const at = (env: NodeJS.ProcessEnv) => new Redactor(cfg, env);
  const r = at({ DB_PASSWORD: "real-value-1", PIN: "12" });
  const X = "[REDACTED:env:DB_PASSWORD]";
  for (const [given, want] of [
    [{ password: "real-value-1" }, { password: X }],
    [{ password: "12" }, { password: "[REDACTED:env:PIN]" }],
    ['{"password":"real-value-1"}', `{"password":"${X}"}`],
    ["use real-value-1 here", `use ${X} here`],
    [{ password: X }, { password: X }],
  ]) {
    assert.deepEqual(r.noting(given), { value: want, unchecked: [] });
    assert.deepEqual(at({ DB_PASSWORD: "dummy-in-ci", PIN: "9" }).value(JSON.parse(JSON.stringify(given).replaceAll("real-value-1", "dummy-in-ci").replace('"12"', '"9"'))), want, "a stand-in works the same");
  }
  assert.deepEqual(r.noting({ password: "invented", q: "n 12" }), { value: { password: "[REDACTED:key:password]", q: "n 12" }, unchecked: ["key:password"] });
  assert.deepEqual(r.noting('{"api_key":"invented"}').unchecked, ["key:api_key"]);
  assert.deepEqual(r.noting("ghp_abcdefghijklmnopqrstuvwxyz0123456789").unchecked, ["github-token"]);
  assert.deepEqual(r.noting({ password: "[REDACTED:key:password]" }).unchecked, [], "supplied by the recording");
});

test("cassettes from before 0.6 redact named variables under sensitive keys as they did", () => {
  const { envFirst: _, ...old } = { ...defaultConfig(), env: ["P"] };
  assert.deepEqual(new Redactor(old, { P: "real-value-1" }).value({ password: "real-value-1" }), { password: "[REDACTED:key:password]" });
});
