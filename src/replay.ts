import type { Readable, Writable } from "node:stream";
import { Answers } from "./answers.ts";
import type { Cassette, JsonRpcMessage } from "./cassette.ts";
import { onLines } from "./lines.ts";
import { play, ReplaySession, type ReplayReport, type SessionOptions } from "./session.ts";

export { NO_RECORDING } from "./session.ts";

export interface ReplayOptions extends SessionOptions {
  input?: Readable;
  output?: Writable;
  /** How long to wait for the client to answer a replayed server request (sampling, elicitation). */
  serverRequestTimeoutMs?: number;
  /** Finish early, as if the client had closed stdin. */
  signal?: AbortSignal;
}

/**
 * Serve a cassette as an MCP stdio server. Requests are answered one at a
 * time in arrival order, which is what keeps replay deterministic.
 * Resolves with a report once the client closes stdin.
 */
export async function replay(cassette: Cassette, opts: ReplayOptions = {}): Promise<ReplayReport> {
  return (await replaySession(cassette, opts)).report();
}

/** {@link replay}, resolving with the finished session. */
export function replaySession(cassette: Cassette, opts: ReplayOptions = {}): Promise<ReplaySession> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const session = new ReplaySession(cassette, opts);
  const answers = new Answers(opts.serverRequestTimeoutMs);
  const subscriptions = new Map<unknown, () => void>();
  const send = (msg: JsonRpcMessage) => void output.write(JSON.stringify(msg) + "\n");

  let queue = Promise.resolve();
  const handle = async (msg: JsonRpcMessage) => {
    if (msg.method === "notifications/cancelled") {
      subscriptions.get((msg.params as { requestId?: unknown } | undefined)?.requestId)?.();
      return;
    }
    const reply = session.handle(msg);
    if (!reply) return;
    if (reply.subscribe) subscriptions.set(msg.id, reply.subscribe(send));
    else await play(reply, send, (id) => answers.expect(id));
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

  return new Promise((resolve) => {
    const finish = async () => {
      answers.close();
      await queue;
      resolve(session);
    };
    input.on("end", finish);
    opts.signal?.addEventListener("abort", finish);
  });
}
