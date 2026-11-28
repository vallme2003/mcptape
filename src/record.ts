import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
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
  const [cmd, ...args] = opts.command;
  if (!cmd) return Promise.reject(new Error("record needs a server command after --"));

  const rec = new Recorder({ command: opts.command }, "stdio", opts.redaction, opts.env);
  const child = spawn(cmd, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: opts.env ?? process.env,
    shell: process.platform === "win32",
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
        await rec.save(opts.cassettePath);
        resolve(code ?? 0);
      } catch (err) {
        reject(err);
      }
    });
  });
}
