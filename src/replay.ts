import { setTimeout as sleep } from "node:timers/promises";
import type { Readable, Writable } from "node:stream";
import { Answers } from "./answers.ts";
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
  const session = new ReplaySession(cassette, opts);
  const send = (msg: JsonRpcMessage) => output.write(JSON.stringify(msg) + "\n");

  const answers = new Answers(opts.serverRequestTimeoutMs);

  let queue = Promise.resolve();
  const handle = async (msg: JsonRpcMessage) => {
    const reply = session.handle(msg);
    if (!reply) return;
    for (const m of reply.before) {
      const done = isServerRequest(m) ? answers.expect(String(m.id)) : undefined;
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
      if (!msg.method && answers.settle(msg.id)) continue;
      queue = queue.then(() => handle(msg));
    }
  });

  return new Promise((resolve) =>
    input.on("end", async () => {
      answers.close();
      await queue;
      resolve(session.report());
    }),
  );
}
