// Minimal MCP stdio server for tests. Set BUGGY=1 to make `add` off by one.
import { createInterface } from "node:readline";

const buggy = process.env.BUGGY === "1";
const tools = [
  { name: "add", description: "Add two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } },
  { name: "now", description: "Current time", inputSchema: { type: "object" } },
];

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const text = (t) => ({ content: [{ type: "text", text: String(t) }] });

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      return send({ id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } } });
    case "tools/list":
      return send({ id, result: { tools } });
    case "tools/call": {
      const { name, arguments: args = {} } = params;
      if (name === "add") return send({ id, result: text(args.a + args.b + (buggy ? 1 : 0)) });
      if (name === "now") return send({ id, result: text(Date.now()) });
      return send({ id, error: { code: -32602, message: `Unknown tool ${name}` } });
    }
    default:
      return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
