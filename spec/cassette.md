# mcptape cassette format, v0.6

**Status:** draft. A breaking change bumps the major version, and readers refuse a major version they don't know. Minor versions only add optional fields.

A cassette is one UTF-8 JSON document:

```json
{
  "mcptape": "0.6",
  "recordedAt": "2026-11-27T21:30:00.000Z",
  "transport": "stdio",
  "server": { "command": ["node", "server.mjs"] },
  "redaction": { "rules": [{ "label": "github-token", "pattern": "gh[pousr]_[A-Za-z0-9]{20,}" }], "env": ["API_TOKEN"], "keys": ["password"], "keysInText": true, "envFirst": true },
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
| `transport` | no | `stdio` (default), `http` (Streamable HTTP) or `sse` (the older HTTP+SSE). |
| `server` | yes | `command` (argv) for stdio, `url` for HTTP. Informational only. |
| `redaction` | no | The rules applied at record time. Present means the events are redacted. |
| `events[]` | yes | Every JSON-RPC message, in the order the recorder saw it. |
| `events[].t` | yes | Milliseconds since `recordedAt`. |
| `events[].dir` | yes | `c2s` (client to server) or `s2c` (server to client). |
| `events[].ch` | no | HTTP only: number of the HTTP exchange (one request and its response or stream) that carried the message. A resumed stream continues its exchange. With HTTP+SSE, a stream and the messages posted to its endpoint are one exchange. |
| `events[].status` | no | HTTP status of the response that carried the message, when it was not 2xx. |
| `events[].msg` | yes | The JSON-RPC message, after redaction. JSON-RPC batches are split into one event per message. |

The event log is lossless on purpose. Interactions, matching and diffs are derived from it, so tools can change those rules without re-recording.

Over HTTP, the bodies of every POST, every JSON response and every SSE `data:` payload are recorded. HTTP headers are never recorded. Events a server resends after a reconnect are recorded once. A `server/discover` probe made by a short-lived separate server process is placed at the start of the session that follows.

## Redaction

`redaction.rules[]` holds `{ label, pattern, flags? }`, where `pattern` is an ECMAScript regular expression. `env[]` names environment variables, and their values are redacted as literal strings (values shorter than 6 characters are skipped). `keys[]` lists object keys, compared case-insensitively, whose string values are redacted wherever they appear. When `keysInText` is true, that includes JSON inside strings, at any depth of nesting; the rest of the string is unchanged.

Each match is replaced with `[REDACTED:<label>]`. Env values use the label `env:<NAME>` and keys use `key:<key>`. `server.command` is redacted more strictly, since it is never matched. When `envFirst` is true, env literals are applied first, then keys in text, then rules in order, and a value that equals a named variable keeps the label `env:<NAME>` under a sensitive key too. Otherwise keys in text come first, then env literals, then rules.

A replayer **must** apply the same redaction to incoming requests before matching them, looking env values up in its own environment. It **should** report a match as unverified when it depends on a redacted value that is neither a named variable's nor a placeholder the client was given.

## Derived: interactions

- An **interaction** pairs a `c2s` message that has a `method` and a non-null `id` with the first later `s2c` message that has the same `id` and no `method`. When events have `ch`, the pair must share it. If no request in that exchange matches, the response pairs with a request from another exchange only when exactly one outstanding request has that `id`.
- Any other `s2c` message (a notification, or a server-initiated request) belongs to the `subscriptions/listen` request named by its `io.modelcontextprotocol/subscriptionId`; or the request whose `progressToken` it carries; or else the most recently started request still outstanding (in the same `ch`, when there is one there). If no request is outstanding, it belongs to the last completed interaction as an "after" message.
- A `subscriptions/listen` request is a subscription, not an interaction. Each of its messages is anchored to the latest request sent since the subscription opened.
- A request that never got a response is not an interaction.

A request matches a recorded one of the same era (whether it declares `io.modelcontextprotocol/protocolVersion` in `_meta`), with the same method and the same canonical params. `inputResponses` are compared by name only.

## Derived: canonical form

Used for matching and diffs: JSON with object keys sorted by code point, and every `_meta` key removed at any depth. Arrays keep their order.

## Changes

- **0.6:** added `redaction.envFirst`.
- **0.5:** added `redaction.keysInText`.
- **0.4:** added `events[].status` and the `sse` transport; subscriptions.
- **0.3:** added `events[].ch`. `server.url` no longer includes the query or userinfo.
- **0.2:** added `transport`, `server.url` and `redaction`. Batches are split into events.
- **0.1:** initial draft.
