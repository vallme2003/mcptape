// Minimal MCP stdio server for tests.
//   BUGGY=1          makes `add` off by one
//   FIXTURE_TOKEN    is echoed by `whoami`, to test redaction
import { createInterface } from "node:readline";

const buggy = process.env.BUGGY === "1";
const tools = [
  { name: "add", description: "Add two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } },
  { name: "now", description: "Current time", inputSchema: { type: "object" } },
  { name: "ask", description: "Ask the client's model a question (sampling)", inputSchema: { type: "object" } },
  { name: "slow", description: "Reports progress before answering", inputSchema: { type: "object" } },
  { name: "whoami", description: "Echo the configured token", inputSchema: { type: "object" } },
];

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const text = (t) => ({ content: [{ type: "text", text: String(t) }] });
const waiting = new Map();
let serverSeq = 0;

function request(method, params) {
  const id = `srv-${++serverSeq}`;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (!method && waiting.has(id)) {
    waiting.get(id)(msg.result);
    waiting.delete(id);
    return;
  }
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
      if (name === "ask") {
        const answer = await request("sampling/createMessage", {
          messages: [{ role: "user", content: { type: "text", text: args.q ?? "?" } }],
          maxTokens: 10,
        });
        return send({ id, result: text(`model said: ${answer?.content?.text}`) });
      }
      if (name === "slow") {
        const token = params._meta?.progressToken ?? "p";
        send({ method: "notifications/progress", params: { progressToken: token, progress: 1, total: 2 } });
        send({ method: "notifications/progress", params: { progressToken: token, progress: 2, total: 2 } });
        return send({ id, result: text("done") });
      }
      if (name === "whoami") return send({ id, result: text(`token=${process.env.FIXTURE_TOKEN} key=${args.apiKey ?? ""}`) });
      return send({ id, result: { ...text(`Unknown tool ${name}`), isError: true } });
    }
    default:
      return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
