import { setTimeout as sleep } from "node:timers/promises";
import type { Readable, Writable } from "node:stream";
import type { Cassette, JsonRpcMessage } from "./cassette.ts";
import { onLines } from "./lines.ts";
import { isServerRequest, ReplaySession, type ReplayReport, type SessionOptions } from "./session.ts";

export { NO_RECORDING } from "./session.ts";

export interface ReplayOptions extends SessionOptions {
  input?: Readable;
  output?: Writable;
  /** How long to wait for the client to answer a replayed server request (sampling, elicitation). */
  serverRequestTimeoutMs?: number;
}

/**
 * Serve a cassette as an MCP stdio server. Requests are answered one at a
 * time in arrival order, which is what keeps replay deterministic.
 * Resolves with a report once the client closes stdin.
 */
export function replay(cassette: Cassette, opts: ReplayOptions = {}): Promise<ReplayReport> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const timeoutMs = opts.serverRequestTimeoutMs ?? 30_000;
  const session = new ReplaySession(cassette, opts);
  const send = (msg: JsonRpcMessage) => output.write(JSON.stringify(msg) + "\n");

  const waiting = new Map<string, () => void>();
  const answered = (id: string) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        process.stderr.write(`mcptape: client did not answer server request ${id} within ${timeoutMs} ms\n`);
        resolve();
      }, timeoutMs);
      waiting.set(id, () => {
        clearTimeout(timer);
        waiting.delete(id);
        resolve();
      });
    });

  let queue = Promise.resolve();
  const handle = async (msg: JsonRpcMessage) => {
    const reply = session.handle(msg);
    if (!reply) return;
    for (const m of reply.before) {
      const done = isServerRequest(m) ? answered(String(m.id)) : undefined;
      send(m);
      await done;
    }
    if (reply.delayMs) await sleep(reply.delayMs);
    send(reply.response);
    reply.after.forEach(send);
  };

  onLines(input, (line) => {
    let msgs: JsonRpcMessage[];
    try {
      const parsed = JSON.parse(line);
      msgs = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    for (const msg of msgs) {
      // A client's answer to a replayed server request must not wait behind the queue it unblocks.
      if (!msg.method && msg.id !== undefined && waiting.has(String(msg.id))) {
        waiting.get(String(msg.id))!();
        continue;
      }
      queue = queue.then(() => handle(msg));
    }
  });

  return new Promise((resolve) =>
    input.on("end", async () => {
      await queue;
      resolve(session.report());
    }),
  );
}
