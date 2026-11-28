import type { Readable } from "node:stream";

/**
 * MCP stdio framing is one JSON-RPC message per newline-terminated line.
 * Calls `onLine` for each complete line; a trailing partial line is flushed on end.
 */
export function onLines(stream: Readable, onLine: (line: string) => void): void {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line.trim()) onLine(line);
    }
  });
  stream.on("end", () => {
    if (buf.trim()) onLine(buf);
    buf = "";
  });
}
