# mcptape cassette format, v0.1

**Status:** draft. Breaking changes bump the major version, and readers refuse a major version they don't know.

A cassette is one UTF-8 JSON document:

```json
{
  "mcptape": "0.1",
  "recordedAt": "2026-11-27T21:30:00.000Z",
  "server": { "command": ["node", "server.mjs"] },
  "events": [
    { "t": 0,  "dir": "c2s", "msg": { "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} } },
    { "t": 14, "dir": "s2c", "msg": { "jsonrpc": "2.0", "id": 1, "result": {} } }
  ]
}
```

| Field | Meaning |
|---|---|
| `mcptape` | Format version, `MAJOR.MINOR`. |
| `recordedAt` | ISO 8601 time the recording started. |
| `server.command` | The argv that started the server. Informational only. |
| `events[]` | Every JSON-RPC message, in the order the proxy saw it. |
| `events[].t` | Milliseconds since `recordedAt`. |
| `events[].dir` | `c2s` (client to server) or `s2c` (server to client). |
| `events[].msg` | The JSON-RPC message exactly as sent. |

The event log is lossless on purpose. Interactions, matching and diffs are derived from it, so tools can change those rules without re-recording.

## Derived: interactions

An **interaction** pairs a `c2s` message that has a `method` and a non-null `id` with the next `s2c` message that has the same `id` and no `method`. A request with no response (the session ended first) is not an interaction.

## Derived: canonical form

Used for matching and diffs: JSON with object keys sorted by code point, and every `_meta` key removed at any depth. Arrays keep their order.

## Not yet covered

- Server-to-client requests (`sampling/createMessage`, `elicitation/create`, `roots/list`) are recorded but not replayed.
- Streamable HTTP transport.
- Redaction markers.
