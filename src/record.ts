import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { readFile, rm, stat } from "node:fs/promises";
import { writeCassette, type Cassette, type TapeEvent } from "./cassette.ts";
import { launch } from "./command.ts";
import { onLines } from "./lines.ts";
import { Recorder } from "./recorder.ts";
import type { RedactionConfig } from "./redact.ts";

export interface RecordOptions {
  cassettePath: string;
  command: string[];
  /** Omit to record without redaction. */
  redaction?: RedactionConfig;
  /** Defaults to the process's own stdio; injectable for tests. */
  input?: Readable;
  output?: Writable;
  env?: NodeJS.ProcessEnv;
}

/**
 * Run `command` as an MCP stdio server and sit between it and the client on
 * our stdio, passing every line through unchanged while logging it.
 * Resolves with the server's exit code once the cassette is written.
 */
export function record(opts: RecordOptions): Promise<number> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const [cmd] = opts.command;
  if (!cmd) return Promise.reject(new Error("record needs a server command after --"));

  const rec = new Recorder({ command: opts.command }, "stdio", opts.redaction, opts.env);
  const { file, args, windowsVerbatimArguments } = launch(opts.command, opts.env);
  const child = spawn(file, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: opts.env ?? process.env,
    windowsVerbatimArguments,
  });

  onLines(input, (line) => {
    rec.line("c2s", line);
    if (child.stdin.writable) child.stdin.write(line + "\n");
  });
  input.on("end", () => child.stdin.end());
  child.stdin.on("error", () => {});

  onLines(child.stdout, (line) => {
    rec.line("s2c", line);
    output.write(line + "\n");
  });

  const stop = () => child.kill("SIGTERM");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  return new Promise((resolve, reject) => {
    child.on("error", (err) => reject(new Error(`cannot start ${cmd}: ${err.message}`)));
    child.on("close", async (code) => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      try {
        await saveSession(rec.cassette, opts.cassettePath);
        resolve(code ?? 0);
      } catch (err) {
        reject(err);
      }
    });
  });
}

/** A probe older than this belongs to some other run. */
const PROBE_MAX_AGE_MS = 120_000;

/**
 * Clients that speak both protocol eras may start the server twice: a
 * short-lived copy to probe with `server/discover`, then the real one. The
 * probe must not become the cassette (or make `auto` replay it), so it's kept
 * beside it, and the real session picks it up.
 */
async function saveSession(cassette: Cassette, path: string): Promise<void> {
  const requests = cassette.events.filter((e) => e.dir === "c2s" && e.msg.method && e.msg.id !== undefined);
  const discovers = requests.filter((e) => e.msg.method === "server/discover");
  const probePath = `${path}.probe`;
  if (requests.length > 0 && requests.length === discovers.length) {
    await writeCassette(probePath, cassette);
    return;
  }
  if (discovers.length === 0) {
    try {
      if (Date.now() - (await stat(probePath)).mtimeMs < PROBE_MAX_AGE_MS) {
        const probe = JSON.parse(await readFile(probePath, "utf8")) as { events: TapeEvent[] };
        const ms = probe.events.at(-1)?.t ?? 0;
        cassette.events = [...probe.events, ...cassette.events.map((e) => ({ ...e, t: e.t + ms }))];
      }
    } catch {
      // No usable probe. Replay can answer server/discover without one.
    }
  }
  await rm(probePath, { force: true });
  await writeCassette(path, cassette);
}
