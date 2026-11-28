// A stand-in for an agent: a minimal MCP client that runs a fixed list of tool calls.
//
//   node client.mjs <calls.json> -- <server command...>
//
// Prints one line per response, and answers the server's own requests
// (sampling, elicitation, roots) with canned replies, as a real client would.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";

const sep = process.argv.indexOf("--");
const calls = JSON.parse(readFileSync(process.argv[2], "utf8"));
const [cmd, ...args] = process.argv.slice(sep + 1);
const child = spawn(cmd, args, {
  stdio: ["pipe", "pipe", "inherit"],
  // Bare names like `mcptape` are .cmd shims on Windows and need a shell; absolute paths must not go through one.
  shell: process.platform === "win32" && !isAbsolute(cmd),
});

let nextId = 1;
const pending = new Map();
const serverRequests = [];
const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const request = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    send({ id, method, params });
  });

createInterface({ input: child.stdout }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method && m.id !== undefined) {
    serverRequests.push(m.method);
    const result =
      m.method === "sampling/createMessage"
        ? { role: "assistant", model: "smoke-model", content: { type: "text", text: "sampled answer" }, stopReason: "endTurn" }
        : m.method === "elicitation/create"
          ? { action: "accept", content: {} }
          : m.method === "roots/list"
            ? { roots: [] }
            : {};
    send({ id: m.id, result });
  } else if (!m.method && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
});

const short = (v) => JSON.stringify(v).slice(0, 160);
const init = await request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: { sampling: {}, elicitation: {}, roots: {} },
  clientInfo: { name: "smoke-client", version: "1.0.0" },
});
console.log("initialize ->", short(init.result?.serverInfo ?? init.error));
send({ method: "notifications/initialized" });

const list = await request("tools/list", {});
const names = (list.result?.tools ?? []).map((t) => t.name);
console.log(`tools/list -> ${names.length} tools: ${names.join(", ")}`);

for (const [name, a] of calls) {
  if (!names.includes(name)) {
    console.log(`skip ${name}: not offered by this server`);
    continue;
  }
  const r = await request("tools/call", { name, arguments: a });
  console.log(`tools/call ${name} ->`, short(r.result ?? r.error));
}
console.log("server requests answered:", serverRequests.join(", ") || "none");
child.stdin.end();
