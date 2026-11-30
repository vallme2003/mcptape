# mcptape

[![npm](https://img.shields.io/npm/v/@mcptape/cli)](https://www.npmjs.com/package/@mcptape/cli)
[![ci](https://github.com/vallme2003/mcptape/actions/workflows/ci.yml/badge.svg)](https://github.com/vallme2003/mcptape/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Record and replay [Model Context Protocol](https://modelcontextprotocol.io) sessions, so agent tests run against fixed tool behavior: no live APIs, no side effects, the same results every time.

```
agent ──▶ mcptape record ──▶ real MCP server        stdio or Streamable HTTP
               │
               ▼
         session.json   (the cassette: secrets redacted)
               │
agent ──▶ mcptape replay                            no server needed
```

When you change a model, prompt or tool, `diff` tells you which tool calls changed:

```console
$ mcptape diff golden.json latest.json
~ add({"a":2,"b":2})
    before: {"content":[{"text":"4","type":"text"}]}
    after:  {"content":[{"text":"5","type":"text"}]}

1 difference(s).
```

- **Drops in where the server was.** mcptape replaces the server command (stdio) or URL (HTTP), for every MCP protocol version to 2026-07-28. See [what is tested](#status-and-roadmap).
- **Redacts secrets by default**, before anything is written to disk.
- **Replays everything the server sent:** results, errors, progress notifications, and server-initiated requests such as sampling and elicitation.
- **No runtime dependencies.** Node 22.18+.

## Install

```sh
npm install -g @mcptape/cli
```

## Quick start: one config for local dev and CI

`mcptape auto` records a cassette the first time and replays it from then on. Put it where your client config starts the server:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "mcptape",
      "args": ["auto", "tapes/fs.json", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
    }
  }
}
```

To re-record, set `MCPTAPE_MODE=record`. To make sure CI never reaches a real server, set `MCPTAPE_MODE=replay`.

## Commands

### `record`

```sh
mcptape record tape.json -- <server command...>                      # stdio
mcptape record tape.json --http --upstream https://host/mcp --port 7333   # Streamable HTTP
```

Proxies the client to the real server and passes every message through unchanged. Over HTTP, point the client at the printed URL and press Ctrl-C to save. HTTP headers are forwarded but never recorded.

Over HTTP, record and replay refuse requests from web pages outside this machine (by `Origin`, and by `Host` when bound to loopback). Use `--allow-origin` to accept one.

For servers that need a login, mcptape adds the credentials and the client needs none. Values come from the environment or a browser login, never the command line, and are never recorded:

```sh
mcptape record tape.json --http --upstream https://host/mcp --bearer-env API_TOKEN
mcptape record tape.json --http --upstream https://host/mcp --header-env X-API-Key=API_KEY
mcptape record tape.json --http --upstream https://host/mcp --oauth      # token stays in memory, and is revoked at the end
```

While it runs, programs on your machine can use the server through mcptape with those credentials. It only listens on loopback, only forwards the MCP endpoint, and refuses web pages.

### `replay`

```sh
mcptape replay tape.json [--strict] [--realtime]
mcptape replay tape.json --http --port 7333
```

| Request | Matched on |
|---|---|
| `tools/call`, `resources/read`, `prompts/get`, … | method + params, ignoring key order and `_meta` |
| `initialize`, `server/discover`, `ping`, `*/list` | method (and page), so a different client name or version still connects |

- Identical requests are answered in the order they were recorded. After the recordings run out, the last one repeats.
- A request with no recording gets JSON-RPC error `-32001` describing it, so a test fails loudly and doesn't hang.
- Server notifications and requests recorded during a call are replayed before its response. Replayed server requests (sampling, elicitation) wait for the client's answer.
- In the 2026-07-28 protocol, servers ask through `input_required` results instead. The client's answers may differ from the recorded ones. `subscriptions/listen` streams replay each change after the call that came before it.
- A request is only answered from a recording of the same protocol era (2026-07-28 or earlier).
- `--strict` exits 3 if any request had no recording or was [unverified](#checking-secrets-on-replay), or any recorded call was never made. Use it to catch an agent that silently skipped a step.
- `--report result.json` writes the result to a file, with `"ok": true` when there is nothing to look at. Agents tend to hide what their servers print, so this is the easiest way to see it.
- `--strict` tells you that behavior changed, not that it is wrong. Record the new behavior and use `diff` to decide.
- `--realtime` waits each response's recorded latency, for testing timeouts and spinners.

### `diff`

```sh
mcptape diff golden.json latest.json [--all] [--ignore <path>]... [--ignore-tool <name>]... [--json | --markdown]
```

Calls in the two runs are aligned, so one extra call is reported as one added call rather than a cascade of changes. The exit code is 1 when the runs differ.

- `--ignore 'content.*.text'` drops a dotted path from arguments and results before comparing. `*` matches any key or array index. Quote the path, or your shell (zsh especially) may treat `*` as a filename pattern.
- `--ignore-tool now` leaves out a tool whose output is expected to vary.
- `--all` compares every request (resources, prompts, lists), not only `tools/call`.

### `inspect`

```console
$ mcptape inspect tape.json
fixture 1.0.0  (protocol 2025-06-18, stdio)
recorded 2026-11-27T21:30:00.000Z, 9 messages over 0.4 s
server: node server.mjs
redaction: on

method      calls  errors  p50 ms  max ms
──────────  ─────  ──────  ──────  ──────
initialize      1       0      32      32
tools/call      2       0       1       2
```

### `redact`

```sh
mcptape redact old-tape.json [-o clean.json] [--redact <regex>]...
```

Applies redaction to a cassette recorded without it, or adds rules to one recorded with it.

## Redaction

Redaction runs at record time, so secrets never reach the disk. It is on by default:

- **Patterns** for Anthropic, OpenAI, GitHub, AWS, Slack, Google and Stripe keys, JWTs, bearer tokens and PEM private keys.
- **Keys:** string values under `authorization`, `password`, `secret`, `api_key`, `access_token`, `cookie` and similar keys, including in JSON returned as text (0.3.1 and later).
- **The server's command line:** values of sensitive flags, variables and headers, and credentials in URLs.
- **Yours:** `--redact <regex>`, `--redact-env NAME` (the value of an environment variable) and `--redact-key <key>`.

Each secret becomes a labelled placeholder such as `[REDACTED:github-token]`. The cassette stores the rules but never the secret values. Replay applies the same rules to incoming requests, so a request that carries a real token still matches its recording. Use `--no-redact` to turn redaction off.

### Checking secrets on replay

A redacted value can't be compared, so by itself replay can't tell the recorded password from one the agent made up. mcptape reports such a call as **unverified**, and `--strict` fails. To have the value checked, name the variable that holds it when you record:

```sh
DB_PASSWORD=… mcptape record tape.json --redact-env DB_PASSWORD -- <server>
DB_PASSWORD=anything mcptape replay tape.json --strict
```

On replay, the agent must send whatever `DB_PASSWORD` holds. It doesn't have to be the real secret, so CI can use a stand-in. Nothing derived from the secret is stored in the cassette. If you don't need the check, use `--accept-redacted <label>` (for example `key:password`, or `all`).

HTTP headers are never recorded, so replay doesn't check `Authorization` headers.

> **Cassettes can contain personal data.** By default, redaction covers secrets only: names, email addresses and account details that a tool returns are saved as they are. `--redact-pii` also redacts email addresses, phone numbers, IP addresses and fields such as `username`. It can't recognize names, postal addresses or other free text; use `--redact` and `--redact-key` for those.

Redaction is a safety net, not a guarantee. For example, `password: x` in YAML or `PASSWORD=x` in an env file is not recognized. Review cassettes before committing or sharing them.

## In CI

```yaml
- run: MCPTAPE_MODE=record npm run agent-eval      # writes tapes/latest.json
- uses: vallme2003/mcptape@main
  with:
    before: tapes/golden.json
    after: tapes/latest.json
    ignore-tools: now
```

The action writes a table of changed calls to the job summary and fails the step when tool behavior changed.

## As a library

```ts
import { readCassette, replay, diffCassettes, ReplaySession } from "@mcptape/cli";

const session = new ReplaySession(await readCassette("tape.json"));
const reply = session.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add", arguments: { a: 1, b: 2 } } });
```

`ReplaySession` doesn't depend on a transport, so you can plug it into an in-memory transport in your SDK's tests.

## Format

Cassettes are plain JSON: a lossless, ordered log of every message. See [spec/cassette.md](spec/cassette.md).

## Example

[examples/server-everything](examples/server-everything) records, replays and diffs a session with the official MCP reference server, including sampling, elicitation and redaction. CI runs it on every change.

## How mcptape compares

mcptape tests **agents**: what a real client does against MCP servers. Related tools mostly test the **servers**.

| | mcptape | [MCPSpec](https://github.com/light-handle/mcpspec) | [MCP Inspector](https://github.com/modelcontextprotocol/inspector) |
|---|---|---|---|
| What's under test | The agent (client) | The server | The server, by hand |
| How a recording is made | Transparent proxy: your real agent runs unchanged | Calls you type in MCPSpec's REPL (`.call …`) | n/a |
| Replay | Serves the recording to your agent as the server | Mock server from a recording; or re-runs calls against a new server version | n/a |
| Diff | Two agent runs: added, removed or changed tool calls, aligned | Recording vs. new server version | n/a |
| Server notifications and sampling/elicitation callbacks | Recorded and replayed in position | Not mentioned in its README | Interactive |
| Secret redaction | On by default, at record time | Not mentioned in its README | n/a |
| Also does | | Security audit, quality score, YAML assertions, web UI | Interactive debugging |

These tools fit together. Use MCPSpec or the Inspector to check that your server behaves, and mcptape to check that your agent keeps behaving when the model, prompt or tools change. [mcp-testkit](https://github.com/agentspan-ai/mcp-testkit), a server with fixed, predictable tools, is a good server to record against.

## Status and roadmap

CI runs the official MCP client against the official reference server, directly, through `record` and against `replay`, and requires the same transcript from all three ([matrix](examples/server-everything/matrix.mjs)):

| | 2025-era protocol | 2026-07-28 |
|---|---|---|
| stdio (`record`, `replay`, `auto`) | CI | CI |
| Streamable HTTP | CI, and by hand with 16 public servers | CI, and by hand with 8 of those |
| HTTP+SSE (2024-11-05, deprecated) | CI | n/a |

Credentials for remote servers (fixed tokens, OAuth) are tested in CI against mock servers. OAuth login is also tested by hand with one real service; renewing a token, asking for more scope and revoking are mock-tested only.

Known limits:
- If mcptape is killed, or the server can't revoke tokens, an OAuth login stays valid until it expires.
- OAuth needs dynamic client registration, or a client id you register (`--oauth-client-id`). Client ID Metadata Documents aren't supported.
- Over HTTP, a request the recorded client cancelled replays as "no recording". (Over stdio, cancellation is replayed.)
- A stream that stays silent for 5 minutes while recording is cut, and the client has to reconnect.
- The Tasks extension has no tests.
- **Use 0.2.3 or later**: earlier versions have [security bugs](SECURITY.md) in HTTP mode.

See [ROADMAP.md](ROADMAP.md).

## License

Apache-2.0
