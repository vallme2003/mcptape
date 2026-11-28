import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { FORMAT_VERSION, writeCassette, type Cassette, type Direction } from "./cassette.ts";
import { onLines } from "./lines.ts";

export interface RecordOptions {
  cassettePath: string;
  command: string[];
  /** Defaults to the process's own stdio; injectable for tests. */
  input?: Readable;
  output?: Writable;
}

/**
 * Run `command` as an MCP stdio server and sit between it and the client on
 * our stdio, passing every line through unchanged while logging it.
 * Resolves with the server's exit code once the cassette is written.
 */
export function record(opts: RecordOptions): Promise<number> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const [cmd, ...args] = opts.command;
  if (!cmd) return Promise.reject(new Error("record needs a server command after --"));

  const started = Date.now();
  const cassette: Cassette = {
    mcptape: FORMAT_VERSION,
    recordedAt: new Date(started).toISOString(),
    server: { command: opts.command },
    events: [],
  };

  const log = (dir: Direction, line: string) => {
    try {
      cassette.events.push({ t: Date.now() - started, dir, msg: JSON.parse(line) });
    } catch {
      process.stderr.write(`mcptape: skipped non-JSON ${dir} line: ${line.slice(0, 120)}\n`);
    }
  };

  const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "inherit"] });

  onLines(input, (line) => {
    log("c2s", line);
    child.stdin.write(line + "\n");
  });
  input.on("end", () => child.stdin.end());

  onLines(child.stdout, (line) => {
    log("s2c", line);
    output.write(line + "\n");
  });

  const stop = () => child.kill("SIGTERM");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", async (code) => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      try {
        await writeCassette(opts.cassettePath, cassette);
        resolve(code ?? 0);
      } catch (err) {
        reject(err);
      }
    });
  });
}
