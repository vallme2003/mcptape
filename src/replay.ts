import type { Readable, Writable } from "node:stream";
import { canonical, interactions, type Cassette, type Interaction, type JsonRpcMessage } from "./cassette.ts";
import { onLines } from "./lines.ts";

/** JSON-RPC error code returned when a request has no recording. */
export const NO_RECORDING = -32001;

/**
 * Requests whose params legitimately differ between runs (client info,
 * pagination cursors left out) and whose answer does not depend on them.
 */
const MATCH_BY_METHOD = new Set([
  "initialize",
  "ping",
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
]);

export class Matcher {
  private exact = new Map<string, Interaction[]>();
  private byMethod = new Map<string, Interaction[]>();
  private used = new Map<Interaction[], number>();

  constructor(cassette: Cassette) {
    for (const it of interactions(cassette)) {
      push(this.exact, keyOf(it.method, it.params), it);
      push(this.byMethod, it.method, it);
    }
  }

  /**
   * Identical requests are answered in recorded order; once the recordings run
   * out the last one repeats, so a retry loop still gets an answer.
   */
  match(method: string, params: unknown): Interaction | undefined {
    const list =
      this.exact.get(keyOf(method, params)) ??
      (MATCH_BY_METHOD.has(method) ? this.byMethod.get(method) : undefined);
    if (!list) return undefined;
    const i = this.used.get(list) ?? 0;
    this.used.set(list, i + 1);
    return list[Math.min(i, list.length - 1)];
  }
}

function keyOf(method: string, params: unknown): string {
  return `${method} ${canonical(params ?? null)}`;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export interface ReplayOptions {
  input?: Readable;
  output?: Writable;
}

/** Serve a cassette as an MCP stdio server. Resolves when the client closes stdin. */
export function replay(cassette: Cassette, opts: ReplayOptions = {}): Promise<void> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const matcher = new Matcher(cassette);
  const send = (msg: JsonRpcMessage) => output.write(JSON.stringify(msg) + "\n");

  onLines(input, (line) => {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!msg.method || msg.id === undefined || msg.id === null) return;

    const hit = matcher.match(msg.method, msg.params);
    if (hit) {
      send({ jsonrpc: "2.0", id: msg.id, ...hit.response });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: NO_RECORDING,
          message: `mcptape: no recorded response for ${msg.method}`,
          data: { method: msg.method, params: msg.params ?? null },
        },
      });
    }
  });

  return new Promise((resolve) => input.on("end", resolve));
}
