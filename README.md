# mcptape

Record and replay [Model Context Protocol](https://modelcontextprotocol.io) sessions, so agent tests run against fixed tool behavior: no live APIs, no side effects, the same results every time.

```
agent ──stdio──▶ mcptape record ──stdio──▶ real MCP server
                       │
                       ▼
                 session.json   (the cassette)
                       │
agent ──stdio──▶ mcptape replay          (no server needed)
```

Then compare two runs to find out what changed after you changed a model, prompt or tool:

```console
$ mcptape diff before.json after.json
~ add({"a":2,"b":2})
    before: {"content":[{"text":"4","type":"text"}]}
    after:  {"content":[{"text":"5","type":"text"}]}

1 difference(s).
```

## Install

```sh
npm install -g mcptape     # Node 22.18+
```

## Use

mcptape wraps the command your MCP client already uses to start a server. In any client config that looks like:

```json
{ "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] }
```

**Record** a session:

```json
{ "command": "mcptape", "args": ["record", "fs.json", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"] }
```

**Replay** it (the real server isn't started):

```json
{ "command": "mcptape", "args": ["replay", "fs.json"] }
```

**Diff** two recordings. The exit code is 1 when they differ, so you can use it as a CI gate:

```sh
mcptape diff golden.json latest.json          # human-readable
mcptape diff golden.json latest.json --json   # machine-readable
```

## How replay matches requests

- `tools/call`, `resources/read`, `prompts/get` and other requests match on **method + params**, ignoring object key order and `_meta`.
- `initialize`, `ping` and the `*/list` methods match on **method only**, so a different client name or version still connects.
- Identical requests are answered in the order they were recorded. After the recordings run out, the last one repeats.
- A request with no recording gets JSON-RPC error `-32001` describing the method and params, so a test fails loudly and doesn't hang.

The cassette format is specified in [spec/cassette.md](spec/cassette.md).

## ⚠️ Cassettes can contain secrets

A cassette holds every message verbatim: tool arguments, file contents, API responses, and any tokens they carry. Review a cassette before committing it. Built-in redaction is on the [roadmap](ROADMAP.md).

## Status

v0.1: stdio transport, client→server requests. See [ROADMAP.md](ROADMAP.md) for Streamable HTTP, server-initiated requests (sampling, elicitation) and redaction.

## License

Apache-2.0
