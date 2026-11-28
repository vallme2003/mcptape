import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { readCassette } from "../src/cassette.ts";
import { record } from "../src/record.ts";
import { customRule, defaultConfig, placeholder, Redactor } from "../src/redact.ts";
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
