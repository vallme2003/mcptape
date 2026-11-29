import { FORMAT_VERSION, writeCassette, type Cassette, type Direction, type JsonRpcMessage, type TapeEvent } from "./cassette.ts";
import { redactServer, Redactor, type RedactionConfig } from "./redact.ts";

/** Where an HTTP message was seen. */
export type At = Pick<TapeEvent, "ch" | "status">;

/** Accumulates a cassette, redacting each message as it is logged. */
export class Recorder {
  readonly cassette: Cassette;
  private readonly started = Date.now();
  private readonly redactor: Redactor;

  /** `env` is where `--redact-env` values are looked up: the server's environment. */
  constructor(
    server: Cassette["server"],
    transport: NonNullable<Cassette["transport"]>,
    redaction?: RedactionConfig,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.redactor = redaction ? new Redactor(redaction, env) : Redactor.none();
    this.cassette = {
      mcptape: FORMAT_VERSION,
      recordedAt: new Date(this.started).toISOString(),
      transport,
      server: redaction ? redactServer(server, this.redactor) : server,
      ...(redaction ? { redaction } : {}),
      events: [],
    };
  }

  /** Log one line of wire text, which may hold a single message or a JSON-RPC batch. */
  line(dir: Direction, text: string, at: At = {}): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      process.stderr.write(`mcptape: skipped non-JSON ${dir} line: ${text.slice(0, 120)}\n`);
      return;
    }
    for (const msg of Array.isArray(parsed) ? parsed : [parsed]) this.message(dir, msg as JsonRpcMessage, at);
  }

  message(dir: Direction, msg: JsonRpcMessage, at: At = {}): void {
    this.cassette.events.push({
      t: Date.now() - this.started,
      dir,
      ...at,
      msg: this.redactor.value(msg),
    });
  }

  save(path: string): Promise<void> {
    return writeCassette(path, this.cassette);
  }
}
