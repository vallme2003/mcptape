#!/usr/bin/env node
import { readCassette } from "./cassette.ts";
import { diffCassettes, formatChanges } from "./diff.ts";
import { record } from "./record.ts";
import { replay } from "./replay.ts";

const USAGE = `mcptape: record and replay MCP stdio sessions

Usage:
  mcptape record <cassette.json> -- <server command...>
      Run the server, proxy the client's stdio to it, and save every message.

  mcptape replay <cassette.json>
      Act as the server, answering requests from the recording.

  mcptape diff <before.json> <after.json> [--json]
      Compare the tool calls in two recordings. Exits 1 when they differ.
`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "record": {
      const sep = rest.indexOf("--");
      const cassettePath = rest[0];
      if (!cassettePath || sep !== 1 || rest.length < 3) return usage();
      return record({ cassettePath, command: rest.slice(sep + 1) });
    }
    case "replay": {
      if (rest.length !== 1) return usage();
      await replay(await readCassette(rest[0]));
      return 0;
    }
    case "diff": {
      const json = rest.includes("--json");
      const files = rest.filter((a) => a !== "--json");
      if (files.length !== 2) return usage();
      const [before, after] = await Promise.all(files.map(readCassette));
      const changes = diffCassettes(before, after);
      process.stdout.write(json ? JSON.stringify(changes, null, 2) + "\n" : formatChanges(changes));
      return changes.length ? 1 : 0;
    }
    case "-h":
    case "--help":
      process.stdout.write(USAGE);
      return 0;
    default:
      return usage();
  }
}

function usage(): number {
  process.stderr.write(USAGE);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: Error) => {
    process.stderr.write(`mcptape: ${err.message}\n`);
    process.exit(2);
  },
);
