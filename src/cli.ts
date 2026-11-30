#!/usr/bin/env node
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { readCassette, writeCassette, type Cassette } from "./cassette.ts";
import { diffCassettes, formatChanges, formatMarkdown } from "./diff.ts";
import { OAuth } from "./oauth.ts";
import { recordHttp, replayHttp, type Credentials } from "./http.ts";
import { formatSummary, summarize } from "./inspect.ts";
import { record } from "./record.ts";
import { customRule, defaultConfig, redactServer, Redactor, type RedactionConfig } from "./redact.ts";
import { replaySession } from "./replay.ts";
import { formatReport, isClean, type ReplayReport } from "./session.ts";

const VERSION = "0.3.2";

const USAGE = `mcptape ${VERSION}: record and replay MCP sessions

Usage:
  mcptape record <cassette> [redaction] -- <server command...>
  mcptape record <cassette> [redaction] --http --upstream <url> [--port N]
      Proxy a client to a real server and save every message.

  mcptape replay <cassette> [--strict] [--realtime] [--http [--port N]]
      Act as the server, answering requests from the recording.

  mcptape auto <cassette> [redaction] -- <server command...>
      Replay if the cassette exists, record it if not.
      MCPTAPE_MODE=record|replay|auto overrides the choice.

  mcptape diff <before> <after> [--all] [--ignore <path>]... [--ignore-tool <name>]...
               [--json | --markdown]
      Compare the calls in two recordings. Exits 1 when they differ.

  mcptape inspect <cassette> [--json]
      Summarize a recording: methods, tools, errors, latency.

  mcptape redact <cassette> [-o <out>] [redaction]
      Apply redaction to an existing cassette (in place unless -o).

Redaction (record, auto, redact). Built-in secret patterns are on by default:
  --redact <regex>       also redact text matching this pattern (repeatable)
  --redact-env <NAME>    also redact the value of this environment variable (repeatable)
  --redact-key <key>     also redact string values under this object key (repeatable)
  --redact-pii           also redact emails, phone numbers, IP addresses and fields such as "username"
  --no-redact            turn all redaction off

Credentials (record --http). mcptape adds them, so the client needs none. Never recorded:
  --bearer-env <NAME>           send this environment variable as a bearer token
  --header-env <Header>=<NAME>  send it as this header (repeatable)
  --oauth                       log in with OAuth in your browser; the token stays in memory
  --oauth-client-id <id>        for servers without dynamic client registration
  --oauth-client-secret-env <NAME>, --oauth-scope <scopes>

HTTP:
  --allow-origin <origin>  accept this browser origin (repeatable; loopback origins are always accepted)

Replay:
  --strict               exit 3 if any request had no recording or was unverified, or any recording went unused
  --report <file>        write the result there as JSON (agents tend to hide what their servers print)
  --accept-redacted <label>  don't report this kind of redacted value as unverified, e.g. key:password, or all (repeatable)
  --realtime             wait each response's recorded latency
`;

class UsageError extends Error {}

const redactionOptions = {
  redact: { type: "string", multiple: true },
  "redact-env": { type: "string", multiple: true },
  "redact-key": { type: "string", multiple: true },
  "redact-pii": { type: "boolean" },
  "no-redact": { type: "boolean" },
} as const;

const httpOptions = {
  http: { type: "boolean" },
  upstream: { type: "string" },
  port: { type: "string" },
  host: { type: "string" },
  path: { type: "string" },
  "allow-origin": { type: "string", multiple: true },
} as const;

const credentialOptions = {
  "bearer-env": { type: "string" },
  "header-env": { type: "string", multiple: true },
  oauth: { type: "boolean" },
  "oauth-client-id": { type: "string" },
  "oauth-client-secret-env": { type: "string" },
  "oauth-scope": { type: "string" },
} as const;

const replayOptions = {
  strict: { type: "boolean" },
  realtime: { type: "boolean" },
  report: { type: "string" },
  "accept-redacted": { type: "string", multiple: true },
} as const;

function parse(
  args: string[],
  options: ParseArgsOptionsConfig,
): { values: Record<string, unknown>; positionals: string[]; command: string[] } {
  try {
    const sep = args.indexOf("--");
    const own = sep === -1 ? args : args.slice(0, sep);
    const command = sep === -1 ? [] : args.slice(sep + 1);
    const { values, positionals } = parseArgs({ args: own, options, allowPositionals: true, strict: true });
    return { values, positionals, command };
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

function redactionFrom(v: Record<string, unknown>): RedactionConfig | undefined {
  if (v["no-redact"] && v["redact-pii"]) throw new UsageError("--no-redact and --redact-pii can't be combined");
  if (v["no-redact"]) return undefined;
  const cfg = defaultConfig({ pii: !!v["redact-pii"] });
  ((v.redact as string[]) ?? []).forEach((p, i) => cfg.rules.push(customRule(p, i)));
  cfg.env.push(...((v["redact-env"] as string[]) ?? []));
  cfg.keys.push(...((v["redact-key"] as string[]) ?? []));
  return cfg;
}

function port(v: unknown): number {
  if (v === undefined) return 0;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new UsageError(`--port must be 0-65535, got ${v}`);
  return n;
}

function one(positionals: string[], what: string): string {
  if (positionals.length !== 1) throw new UsageError(`expected exactly one ${what}`);
  return positionals[0];
}

/** Resolves when the process is asked to stop. */
function untilSignal(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
}

async function finishReplay(report: ReplayReport, v: Record<string, unknown>, probeOnly = false): Promise<number> {
  const ok = isClean(report);
  if (v.strict || report.unmatched.length || report.unverified.length) process.stderr.write(formatReport(report));
  // Clients may start a second copy just to probe. Its report would hide the real one.
  if (v.report && !probeOnly) await writeFile(v.report as string, JSON.stringify({ ok, ...report }, null, 2) + "\n");
  return v.strict && !ok ? 3 : 0;
}

/** A report left by an earlier run must not pass for this one's. */
async function clearReport(v: Record<string, unknown>): Promise<void> {
  if (v.report) await rm(v.report as string, { force: true });
}

async function replayStdio(cassette: Cassette, v: Record<string, unknown>): Promise<number> {
  const stop = new AbortController();
  for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => stop.abort());
  const session = await replaySession(cassette, { realtime: !!v.realtime, acceptRedacted: v["accept-redacted"] as string[], signal: stop.signal });
  return finishReplay(session.report(), v, session.probeOnly);
}

/** Redacted variables that this run would need in order to match. */
function warnUnset(cassette: Cassette): void {
  const sent = JSON.stringify(cassette.events.filter((e) => e.dir === "c2s"));
  for (const name of cassette.redaction?.env ?? []) {
    if (!process.env[name] && sent.includes(`[REDACTED:env:${name}]`)) {
      process.stderr.write(`mcptape: ${name} is not set, so requests that carry it won't match. Any value works, as long as the agent uses the same one.\n`);
    }
  }
}

function secret(name: unknown, flag: string): string {
  const value = process.env[name as string];
  if (!value) throw new UsageError(`${flag}: environment variable ${name} is not set`);
  return value;
}

/** Credentials come from the environment or a login, never the command line, where other processes could read them. */
async function credentialsFrom(v: Record<string, unknown>, redaction: RedactionConfig | undefined): Promise<Credentials | undefined> {
  const fixed: Record<string, string> = {};
  if (v["bearer-env"]) {
    fixed.authorization = `Bearer ${secret(v["bearer-env"], "--bearer-env")}`;
    redaction?.env.push(v["bearer-env"] as string);
  }
  for (const pair of (v["header-env"] as string[]) ?? []) {
    const m = /^([^=]+)=(.+)$/.exec(pair);
    if (!m) throw new UsageError("--header-env takes <Header>=<ENV_NAME>");
    fixed[m[1].toLowerCase()] = secret(m[2], "--header-env");
    redaction?.env.push(m[2]);
  }
  if (v.oauth) {
    if (fixed.authorization) throw new UsageError("--oauth and an authorization header can't be combined");
    const oauth = new OAuth({
      upstream: v.upstream as string,
      clientId: v["oauth-client-id"] as string | undefined,
      clientSecret: v["oauth-client-secret-env"] ? secret(v["oauth-client-secret-env"], "--oauth-client-secret-env") : undefined,
      scope: v["oauth-scope"] as string | undefined,
    });
    await oauth.login();
    return {
      headers: async () => ({ ...fixed, ...(await oauth.headers()) }),
      refused: (res) => oauth.refused(res),
      close: () => oauth.close(),
    };
  }
  return Object.keys(fixed).length ? { headers: async () => fixed } : undefined;
}

async function cmdRecord(args: string[]): Promise<number> {
  const { values: v, positionals, command } = parse(args, { ...redactionOptions, ...httpOptions, ...credentialOptions });
  const cassettePath = one(positionals, "cassette path");
  const redaction = redactionFrom(v);
  if (v.http) {
    if (!v.upstream) throw new UsageError("--http needs --upstream <url>");
    const credentials = await credentialsFrom(v, redaction);
    const starting = recordHttp({ cassettePath, credentials, upstream: v.upstream as string, port: port(v.port), host: v.host as string, redaction, allowedOrigins: v["allow-origin"] as string[] });
    const h = await starting.catch(async (err) => {
      await credentials?.close?.();
      throw err;
    });
    process.stderr.write(`mcptape: recording ${v.upstream} — point your client at ${h.url} (Ctrl-C to save)\n`);
    await untilSignal();
    await h.close();
    process.stderr.write(`mcptape: saved ${cassettePath}\n`);
    return 0;
  }
  if (command.length === 0) throw new UsageError("record needs a server command after --, or --http --upstream <url>");
  return record({ cassettePath, command, redaction });
}

async function cmdReplay(args: string[]): Promise<number> {
  const { values: v, positionals } = parse(args, { ...replayOptions, ...httpOptions });
  const cassette = await readCassette(one(positionals, "cassette path"));
  const opts = { realtime: !!v.realtime, acceptRedacted: v["accept-redacted"] as string[] };
  await clearReport(v);
  warnUnset(cassette);
  if (v.http) {
    const h = await replayHttp(cassette, { ...opts, port: port(v.port), host: v.host as string, path: v.path as string, allowedOrigins: v["allow-origin"] as string[] });
    process.stderr.write(`mcptape: replaying on ${h.url} (Ctrl-C to stop)\n`);
    await untilSignal();
    await h.close();
    return finishReplay(h.report(), v);
  }
  return replayStdio(cassette, v);
}

async function cmdAuto(args: string[]): Promise<number> {
  const { values: v, positionals, command } = parse(args, { ...redactionOptions, ...replayOptions });
  const cassettePath = one(positionals, "cassette path");
  const mode = process.env.MCPTAPE_MODE ?? "auto";
  if (!["auto", "record", "replay"].includes(mode)) throw new UsageError(`MCPTAPE_MODE must be auto, record or replay, got ${mode}`);
  const replaying = mode === "replay" || (mode === "auto" && existsSync(cassettePath));
  if (replaying) {
    const cassette = await readCassette(cassettePath);
    await clearReport(v);
    warnUnset(cassette);
    return replayStdio(cassette, v);
  }
  if (command.length === 0) throw new UsageError(`no cassette at ${cassettePath} and no server command after -- to record one`);
  process.stderr.write(`mcptape: recording ${cassettePath}\n`);
  return record({ cassettePath, command, redaction: redactionFrom(v) });
}

async function cmdDiff(args: string[]): Promise<number> {
  const { values: v, positionals } = parse(args, {
    json: { type: "boolean" },
    markdown: { type: "boolean" },
    all: { type: "boolean" },
    ignore: { type: "string", multiple: true },
    "ignore-tool": { type: "string", multiple: true },
  });
  if (positionals.length !== 2) throw new UsageError("diff needs two cassette paths");
  const [before, after] = await Promise.all(positionals.map(readCassette));
  const changes = diffCassettes(before, after, {
    all: !!v.all,
    ignorePaths: v.ignore as string[],
    ignoreTools: v["ignore-tool"] as string[],
  });
  process.stdout.write(
    v.json
      ? JSON.stringify(changes, null, 2) + "\n"
      : v.markdown
        ? formatMarkdown(changes, basename(positionals[0]), basename(positionals[1]))
        : formatChanges(changes),
  );
  return changes.length ? 1 : 0;
}

async function cmdInspect(args: string[]): Promise<number> {
  const { values: v, positionals } = parse(args, { json: { type: "boolean" } });
  const s = summarize(await readCassette(one(positionals, "cassette path")));
  process.stdout.write(v.json ? JSON.stringify(s, null, 2) + "\n" : formatSummary(s));
  return 0;
}

async function cmdRedact(args: string[]): Promise<number> {
  const { values: v, positionals } = parse(args, { ...redactionOptions, out: { type: "string", short: "o" } });
  const path = one(positionals, "cassette path");
  const cfg = redactionFrom(v);
  if (!cfg) throw new UsageError("--no-redact makes redact a no-op");
  const cassette = await readCassette(path);
  const merged: RedactionConfig = cassette.redaction
    ? {
        rules: dedupeBy([...cassette.redaction.rules, ...cfg.rules], (r) => r.pattern),
        env: [...new Set([...cassette.redaction.env, ...cfg.env])],
        keys: [...new Set([...cassette.redaction.keys, ...cfg.keys])],
        keysInText: true,
        envFirst: cassette.redaction.envFirst,
      }
    : cfg;
  const r = new Redactor(merged);
  const before = JSON.stringify([cassette.events, cassette.server]);
  cassette.events = cassette.events.map((e) => ({ ...e, msg: r.value(e.msg) }));
  cassette.server = redactServer(cassette.server, r);
  cassette.redaction = merged;
  const out = (v.out as string) ?? path;
  await writeCassette(out, cassette);
  const changed = before !== JSON.stringify([cassette.events, cassette.server]);
  process.stderr.write(`mcptape: ${changed ? "redacted" : "nothing to redact in"} ${path}${out !== path ? ` → ${out}` : ""}\n`);
  return 0;
}

function dedupeBy<T>(xs: T[], key: (x: T) => string): T[] {
  const seen = new Set<string>();
  return xs.filter((x) => (seen.has(key(x)) ? false : (seen.add(key(x)), true)));
}

const COMMANDS: Record<string, (args: string[]) => Promise<number>> = {
  record: cmdRecord,
  replay: cmdReplay,
  auto: cmdAuto,
  diff: cmdDiff,
  inspect: cmdInspect,
  redact: cmdRedact,
};

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (cmd === "-v" || cmd === "--version") {
    process.stdout.write(VERSION + "\n");
    return 0;
  }
  const run = cmd ? COMMANDS[cmd] : undefined;
  if (!run) throw new UsageError(cmd ? `unknown command ${cmd}` : "no command given");
  return run(rest);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: Error) => {
    if (err instanceof UsageError) {
      process.stderr.write(`mcptape: ${err.message}\n\n${USAGE}`);
    } else {
      process.stderr.write(`mcptape: ${err.message}\n`);
    }
    process.exit(2);
  },
);
