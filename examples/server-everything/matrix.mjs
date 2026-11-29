// Compatibility matrix: the official MCP client and reference server, with
// mcptape between them, over every transport and protocol era they share.
// Each cell runs the same session directly, through `record`, and against
// `replay` with the server stopped; all three transcripts must be the same.
//
//   node matrix.mjs [path to mcptape's dist folder]
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const here = fileURLToPath(new URL(".", import.meta.url));
const dist = resolve(process.argv[2] ?? join(here, "node_modules/@mcptape/cli/dist"));
const { readCassette, recordHttp, replayHttp } = await import(pathToFileURL(join(dist, "index.js")).href);
const cli = join(dist, "cli.js");
const server = join(here, "node_modules/@modelcontextprotocol/server-everything/dist/index.js");
const out = mkdtempSync(join(tmpdir(), "mcptape-matrix-"));
const MODERN = "2026-07-28";

const within = (ms, p, what) => Promise.race([p, sleep(ms, undefined, { ref: false }).then(() => { throw new Error(`${what}: no result in ${ms} ms`); })]);

/** One scripted session. `answer` is what the client's model says when sampled. */
async function session(transport, mode, answer) {
  const log = [];
  const changed = [];
  const client = new Client({ name: "matrix", version: "1.0.0" }, { capabilities: { sampling: {}, elicitation: { form: {} }, roots: {} }, versionNegotiation: { mode } });
  client.setRequestHandler("sampling/createMessage", () => (log.push("asked: sampling"), { role: "assistant", model: "m", content: { type: "text", text: answer } }));
  client.setRequestHandler("elicitation/create", () => (log.push("asked: elicitation"), { action: "decline" }));
  client.setRequestHandler("roots/list", () => ({ roots: [] }));
  client.setNotificationHandler("notifications/tools/list_changed", () => void changed.push("tools"));
  client.setNotificationHandler("notifications/prompts/list_changed", () => void changed.push("prompts"));
  const call = async (name, args = {}, opts) => {
    const r = await within(15000, client.callTool({ name, arguments: args }, opts), name);
    log.push(`${name}: ${(r.content ?? []).map((c) => c.text ?? c.type).join(" ").replace(/\s+/g, " ").slice(0, 90)}`);
  };
  try {
    await within(15000, client.connect(transport), "connect");
    const version = client.getNegotiatedProtocolVersion();
    log.push(`connected: ${version}`);
    let sub;
    if (version >= MODERN) sub = await within(8000, client.listen({ toolsListChanged: true, promptsListChanged: true }), "listen");
    else await sleep(300); // let a 2025-era client open its GET stream
    log.push(`tools: ${(await within(8000, client.listTools(), "tools/list")).tools.length}`);
    await call("echo", { message: "héllo 🎙" });
    await call("get-sum", { a: 2, b: 40 });
    let progress = 0;
    await call("trigger-long-running-operation", { duration: 1, steps: 2 }, { onprogress: () => progress++ });
    // How many is up to timing in the client, even without mcptape.
    log.push(`progress arrived: ${progress > 0}`);
    await call("trigger-sampling-request", { prompt: "hi", maxTokens: 5 });
    await call("trigger-elicitation-request");
    changed.length = 0;
    await call("trigger-list-changed");
    for (let i = 0; i < 20 && !changed.length; i++) await sleep(100);
    log.push(`change notification after trigger-list-changed: ${changed.length > 0}`);
    await sub?.close();
  } catch (e) {
    log.push(`ERROR ${e.message.slice(0, 160)}`);
  }
  await Promise.race([client.close().catch(() => {}), sleep(3000)]);
  return log;
}

function freePort() {
  return new Promise((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); });
  });
}

async function httpServer(kind) {
  const port = await freePort();
  const child = spawn(process.execPath, [server, kind], { env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try { await fetch(`http://127.0.0.1:${port}/nothing`); break; } catch { await sleep(100); }
  }
  return { url: `http://127.0.0.1:${port}/${kind === "sse" ? "sse" : "mcp"}`, stop: () => new Promise((r) => (child.once("exit", r), child.kill("SIGKILL"))) };
}

const stdio = (...args) => new StdioClientTransport({ command: process.execPath, args, stderr: "ignore" });
const http = (url) => new StreamableHTTPClientTransport(new URL(url));
const sse = (url) => new SSEClientTransport(new URL(url));

let failed = 0;
async function cell(name, { direct, record, replay, mode }) {
  const live = await session(await direct(), mode, "live answer");
  const recorded = await record((t) => session(t, mode, "live answer"));
  // A different model answer on replay: the recorded result must still come back.
  const replayed = await replay((t) => session(t, mode, "a different answer"));
  const problems = [];
  if (live.some((l) => l.startsWith("ERROR"))) problems.push(`the direct run fails without mcptape: ${live.at(-1)}`);
  for (const [what, got] of [["record", recorded], ["replay", replayed]]) {
    if (JSON.stringify(got) === JSON.stringify(live)) continue;
    const i = live.findIndex((l, k) => got[k] !== l);
    problems.push(`${what} line ${i}: expected ${JSON.stringify(live[i])}, got ${JSON.stringify(got[i === -1 ? live.length : i])}`);
  }
  if (problems.length) failed++;
  console.log(`${problems.length ? "FAIL" : "ok  "}  ${name}  (${live[0]}, ${live.length} checks)`);
  for (const p of problems) console.log(`      ${p}`);
}

for (const [era, mode] of [["2025 era", "legacy"], ["2026-07-28", { pin: MODERN }], ["auto-negotiated", "auto"]]) {
  const tape = join(out, `stdio-${era.slice(0, 4)}.json`);
  await cell(`stdio, ${era}`, {
    mode,
    direct: () => stdio(server, "stdio"),
    record: (run) => run(stdio(cli, "record", tape, "--", process.execPath, server, "stdio")),
    replay: (run) => run(stdio(cli, "replay", tape)),
  });
  const autoTape = join(out, `auto-${era.slice(0, 4)}.json`);
  await cell(`stdio \`mcptape auto\`, ${era}`, {
    mode,
    direct: () => stdio(server, "stdio"),
    record: (run) => run(stdio(cli, "auto", autoTape, "--", process.execPath, server, "stdio")),
    replay: (run) => run(stdio(cli, "auto", autoTape)),
  });
}

async function overHttp(kind, name, mode, connect) {
  const up = await httpServer(kind);
  const tape = join(out, `${kind}-${name.replace(/\W/g, "")}.json`);
  await cell(name, {
    mode,
    direct: () => connect(up.url),
    record: async (run) => {
      const h = await recordHttp({ cassettePath: tape, upstream: up.url });
      const log = await run(connect(h.url));
      await h.close();
      await up.stop();
      return log;
    },
    replay: async (run) => {
      const h = await replayHttp(await readCassette(tape), kind === "sse" ? { path: "/sse" } : {});
      const log = await run(connect(h.url));
      await h.close();
      return log;
    },
  });
}
await overHttp("streamableHttp", "Streamable HTTP, 2025 era", "legacy", http);
await overHttp("streamableHttp", "Streamable HTTP, 2026-07-28", { pin: MODERN }, http);
await overHttp("streamableHttp", "Streamable HTTP, auto-negotiated", "auto", http);
await overHttp("sse", "HTTP+SSE (2024-11-05)", "legacy", sse);

console.log(failed ? `\n${failed} failing` : "\nall passing");
process.exit(failed ? 1 : 0);
