import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { interactions, readCassette } from "../src/cassette.ts";
import { launch } from "../src/command.ts";
import { record } from "../src/record.ts";
import { drive, tempPath } from "./helpers.ts";

const ARGS = ["plain", "with space", 'quote"inside', "back\\slash\\", "a&b|c>d<e", "%PATH%", "^caret", "(paren)", "!bang!", "", "ünï 🎙"];
const ECHO = `const a=process.argv.slice(2);require("readline").createInterface({input:process.stdin}).on("line",l=>console.log(JSON.stringify({jsonrpc:"2.0",id:JSON.parse(l).id,result:a})));\n`;

async function argsSeenBy(command: string[]) {
  const path = await tempPath();
  await drive((input, output) => record({ cassettePath: path, command, input, output }), [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
  return interactions(await readCassette(path))[0].response.result;
}

test("server arguments arrive exactly as given, from a path with spaces", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "mcp tape-")), "my server");
  await mkdir(dir);
  const script = join(dir, "echo args.js");
  await writeFile(script, ECHO);
  assert.deepEqual(await argsSeenBy([process.execPath, script, ...ARGS]), ARGS);
});

test("so they do through a launcher script, as npx and npm bins are", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "mcp tape-")), "my server");
  await mkdir(dir);
  await writeFile(join(dir, "echo.js"), ECHO);
  const win = process.platform === "win32";
  const shim = join(dir, win ? "echo.cmd" : "echo");
  await writeFile(shim, win ? `@"${process.execPath}" "%~dp0echo.js" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "echo.js")}" "$@"\n`);
  if (!win) await chmod(shim, 0o755);
  // A batch file expands its own arguments a second time, which npm's shims (in node_modules/.bin) are escaped for.
  const args = win ? ["plain", "with space", "", "ünï"] : ARGS;
  assert.deepEqual(await argsSeenBy([shim, ...args]), args);
});

test("executables are started directly, without a shell", () => {
  assert.deepEqual(launch(["node", "a b"], {}, "linux"), { file: "node", args: ["a b"] });
  assert.deepEqual(launch(["C:\\x y\\node.exe", "a b"], { PATHEXT: ".EXE" }, "win32"), { file: "C:\\x y\\node.exe", args: ["a b"] });
});
