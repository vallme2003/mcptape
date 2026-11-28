// End-to-end check against the official MCP reference server. Run with `npm test`.
// Records a live session, replays it with no server, and diffs a changed run.
// Exits non-zero on the first thing that doesn't hold.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const mcptape = join(here, "node_modules/@mcptape/cli/dist/cli.js");
const server = join(here, "node_modules/@modelcontextprotocol/server-everything/dist/index.js");
const out = mkdtempSync(join(tmpdir(), "mcptape-example-"));
const golden = join(out, "golden.json");
const changed = join(out, "changed.json");
const SECRET = "ghp_FAKEfakeFAKEfake0123456789abcdefgh";

function run(args, label) {
  const r = spawnSync(process.execPath, args, { cwd: here, encoding: "utf8" });
  if (r.error) throw r.error;
  return { ...r, label };
}
const client = (calls, ...cmd) => run(["client.mjs", calls, "--", process.execPath, ...cmd]);
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${what}`);
  if (!ok) process.exitCode = 1;
};

const live = client("calls.json", mcptape, "record", golden, "--", process.execPath, server, "stdio");
check(live.status === 0, "record: live session through the proxy");
check(live.stdout.includes(SECRET), "record: the client sees real values");
check(live.stdout.includes("server requests answered: sampling/createMessage, elicitation/create"), "record: server requests pass through");

const tape = readFileSync(golden, "utf8");
check(!tape.includes(SECRET), "record: the secret is not in the cassette");
check(tape.includes("[REDACTED:github-token]"), "record: the secret is replaced by a placeholder");

const replayed = client("calls.json", mcptape, "replay", golden, "--strict");
check(replayed.status === 0, "replay --strict: every request matched, none unused");
check(
  replayed.stdout === live.stdout.replaceAll(SECRET, "[REDACTED:github-token]"),
  "replay: output identical to the live run (apart from the redacted secret)",
);

client("calls-changed.json", mcptape, "record", changed, "--", process.execPath, server, "stdio");
const diff = run([mcptape, "diff", golden, changed, "--ignore", "content.*.data"]);
check(diff.status === 1, "diff: exits 1 when runs differ");
const lines = diff.stdout.trim().split("\n");
check(diff.stdout.includes("~ get-sum arguments changed"), "diff: changed arguments are one change");
check(diff.stdout.includes("- trigger-elicitation-request") && diff.stdout.includes("- trigger-long-running-operation"), "diff: dropped calls are reported");
check(lines.at(-1) === "3 difference(s).", "diff: unchanged calls stay aligned");

if (process.exitCode) {
  console.log("\n--- live\n" + live.stdout + "\n--- replayed\n" + replayed.stdout + "\n--- diff\n" + diff.stdout);
}
