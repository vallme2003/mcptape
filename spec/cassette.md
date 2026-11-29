# mcptape cassette format, v0.3

**Status:** draft. A breaking change bumps the major version, and readers refuse a major version they don't know. Minor versions only add optional fields.

A cassette is one UTF-8 JSON document:

```json
{
  "mcptape": "0.3",
  "recordedAt": "2026-11-27T21:30:00.000Z",
  "transport": "stdio",
  "server": { "command": ["node", "server.mjs"] },
  "redaction": { "rules": [{ "label": "github-token", "pattern": "gh[pousr]_[A-Za-z0-9]{20,}" }], "env": ["API_TOKEN"], "keys": ["password"] },
  "events": [
    { "t": 0,  "dir": "c2s", "msg": { "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} } },
    { "t": 14, "dir": "s2c", "msg": { "jsonrpc": "2.0", "id": 1, "result": {} } }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `mcptape` | yes | Format version, `MAJOR.MINOR`. |
| `recordedAt` | yes | ISO 8601 time the recording started. |
| `transport` | no | `stdio` (default) or `http`. |
| `server` | yes | `command` (argv) for stdio, `url` for HTTP. Informational only. |
| `redaction` | no | The rules applied at record time. Present means the events are redacted. |
| `events[]` | yes | Every JSON-RPC message, in the order the recorder saw it. |
| `events[].t` | yes | Milliseconds since `recordedAt`. |
| `events[].dir` | yes | `c2s` (client to server) or `s2c` (server to client). |
| `events[].ch` | no | HTTP only: number of the HTTP exchange (one request and its response or stream) that carried the message. |
| `events[].msg` | yes | The JSON-RPC message, after redaction. JSON-RPC batches are split into one event per message. |

The event log is lossless on purpose. Interactions, matching and diffs are derived from it, so tools can change those rules without re-recording.

Over HTTP, the bodies of every POST, every JSON response and every SSE `data:` payload are recorded. HTTP headers are never recorded.

## Redaction

`redaction.rules[]` holds `{ label, pattern, flags? }`, where `pattern` is an ECMAScript regular expression. `env[]` names environment variables, and their values are redacted as literal strings (values shorter than 6 characters are skipped). `keys[]` lists object keys, compared case-insensitively, whose string values are redacted wherever they appear.

Each match is replaced with `[REDACTED:<label>]`. Env values use the label `env:<NAME>` and keys use `key:<key>`. Env literals are applied first, then rules in order.

A replayer **must** apply the same redaction to incoming requests before matching them, looking env values up in its own environment.

## Derived: interactions

- An **interaction** pairs a `c2s` message that has a `method` and a non-null `id` with the first later `s2c` message that has the same `id` and no `method`. When events have `ch`, the pair must share it. If no request in that exchange matches, the response pairs with a request from another exchange only when exactly one outstanding request has that `id`.
- Any other `s2c` message (a notification, or a server-initiated request) belongs to the most recently started request still outstanding (in the same `ch`, when there is one there). If no request is outstanding, it belongs to the last completed interaction as an "after" message.
- A request that never got a response is not an interaction.

## Derived: canonical form

Used for matching and diffs: JSON with object keys sorted by code point, and every `_meta` key removed at any depth. Arrays keep their order.

## Changes

- **0.3:** added `events[].ch`. `server.url` no longer includes the query or userinfo.
- **0.2:** added `transport`, `server.url` and `redaction`. Batches are split into events.
- **0.1:** initial draft.
