import { FORMAT_VERSION, writeCassette, type Cassette, type Direction, type JsonRpcMessage } from "./cassette.ts";
import { Redactor, type RedactionConfig } from "./redact.ts";

/** Accumulates a cassette, redacting each message as it is logged. */
export class Recorder {
  readonly cassette: Cassette;
  private readonly started = Date.now();
  private readonly redactor: Redactor;

  /** `env` is where `--redact-env` values are looked up: the server's environment. */
  constructor(
    server: Cassette["server"],
    transport: "stdio" | "http",
    redaction?: RedactionConfig,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.redactor = redaction ? new Redactor(redaction, env) : Redactor.none();
    this.cassette = {
      mcptape: FORMAT_VERSION,
      recordedAt: new Date(this.started).toISOString(),
      transport,
      server: redaction ? this.redactor.value(server) : server,
      ...(redaction ? { redaction } : {}),
      events: [],
    };
  }

  /** Log one line of wire text, which may hold a single message or a JSON-RPC batch. */
  line(dir: Direction, text: string, ch?: number): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      process.stderr.write(`mcptape: skipped non-JSON ${dir} line: ${text.slice(0, 120)}\n`);
      return;
    }
    for (const msg of Array.isArray(parsed) ? parsed : [parsed]) this.message(dir, msg as JsonRpcMessage, ch);
  }

  message(dir: Direction, msg: JsonRpcMessage, ch?: number): void {
    this.cassette.events.push({
      t: Date.now() - this.started,
      dir,
      ...(ch === undefined ? {} : { ch }),
      msg: this.redactor.value(msg),
    });
  }

  save(path: string): Promise<void> {
    return writeCassette(path, this.cassette);
  }
}
