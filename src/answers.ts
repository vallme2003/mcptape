/** Tracks replayed server requests (sampling, elicitation) until the client answers them. */
export class Answers {
  private readonly waiting = new Map<string, () => void>();
  private readonly timeoutMs: number;
  private closed = false;

  constructor(timeoutMs = 30_000) {
    this.timeoutMs = timeoutMs;
  }

  /** Call before sending the request. Resolves once answered, released or timed out. */
  expect(id: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve();
      };
      const timer = setTimeout(() => {
        process.stderr.write(`mcptape: client did not answer server request ${id} within ${this.timeoutMs} ms\n`);
        finish();
      }, this.timeoutMs);
      this.waiting.set(id, finish);
    });
  }

  /** True when `id` was outstanding. Also used to give up when the client goes away. */
  settle(id: unknown): boolean {
    const finish = this.waiting.get(String(id));
    finish?.();
    return finish !== undefined;
  }

  /** The client is gone: stop waiting, now and for later requests. */
  close(): void {
    this.closed = true;
    for (const finish of [...this.waiting.values()]) finish();
  }
}
