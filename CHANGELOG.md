# Changelog

## 0.3.2
- **Replay now reports matches it can't verify.** When a request matched only because a secret in it is redacted, replay couldn't tell the recorded value from a different one, so in 0.2.0 to 0.3.1 `--strict` could pass for an agent that sent the wrong credential. Such calls are now listed as unverified, and `--strict` fails. Record with `--redact-env <NAME>` to have the value checked, or use `--accept-redacted <label>` to allow it. Thanks to the reader whose question led to this.
- `--redact-env` values are recognized under sensitive keys (`password` and so on) too, so they can be checked there.
- `replay --report <file>` and `auto --report <file>` write the result as JSON.
- Replay reports its result when stopped by a signal, and says when a variable the recording needs isn't set.
- Cassette format 0.6; older cassettes still load and replay. **Library:** `ReplayReport` has `unverified`; new `isClean`.

## 0.3.1
- **Security:** key-based redaction now covers JSON returned as text, and secrets in the server's command line are redacted. See SECURITY.md if you have shared cassettes.
- `--oauth` revokes its tokens when the recording ends, if the server supports it, and says so if it can't.
- `--redact-pii` redacts email addresses, phone numbers, IP addresses and fields such as `username`.
- `inspect` says whether personal details were redacted.
- README: a clear warning that cassettes can contain personal data.
- Cassette format 0.5; older cassettes still load and replay as recorded.


## 0.3.0
- **Protocol revision 2026-07-28**, over stdio and HTTP: `server/discover`, multi round-trip requests, `subscriptions/listen`. Clients that negotiate the version by starting a second copy of the server no longer confuse `record` and `auto`.
- **HTTP:** GET streams, resuming with `Last-Event-ID`, the older HTTP+SSE transport, and HTTP error statuses, on record and replay.
- **Credentials** for remote servers: `--bearer-env`, `--header-env`, `--oauth`.
- **Windows:** server commands and arguments with spaces and special characters.
- **Fixed:** progress notifications carried the recorded client's token, so a new client lost them (all transports). A repeated first page could turn into the second. Cancelled requests.
- `diff` ignores `requestState`, which is new every time. `inspect` understands sessions without a handshake.
- Cassette format 0.4; older cassettes still load.
- **Library:** `Reply.response` is now optional, and `Reply` has `subscribe` and `sent`. `SseParser` callbacks get the event name and id. `replayHttp` defaults to the recorded path.


## 0.2.3
**Security (HTTP mode only; see SECURITY.md):**
- `record --http` can no longer be made to send a request and its credentials to another host (`//other.host/x`).
- `record --http` and `replay --http` refuse foreign `Origin` headers, and foreign `Host` headers when bound to loopback. New `--allow-origin`.

**HTTP fixes:**
- Compressed responses no longer break the client.
- Clients using the same request id at the same time are recorded separately (cassette format 0.3 adds `events[].ch`).
- Multi-byte characters and CRLFs split across chunks are handled correctly.
- Replay waits for the client's answer to sampling and elicitation, as it already did over stdio.
- A client disconnect ends the upstream request. Response headers are sent immediately. All `Set-Cookie` headers are passed on.
- The recorded server URL leaves out the query and userinfo.

**Docs:** corrected claims about HTTP support that went further than the testing did.

## 0.2.2
- `diff`: a call whose arguments changed is reported as one change (`~ get-sum arguments changed`, with before and after), not as a removal plus an addition. The result is shown too if it changed. `--json` marks these with `"argsChanged": true`.
- New example, `examples/server-everything`: record, replay and diff against the official MCP reference server. It runs in CI on macOS, Linux and Windows.
- README: quote `--ignore` paths so the shell doesn't expand `*`.

## 0.2.1
- README: npm, CI and license badges; comparison with MCPSpec, MCP Inspector and mcp-testkit.
- No code changes.

## 0.2.0
- Redaction at record time, on by default: built-in secret patterns, `--redact`, `--redact-env`, `--redact-key`, `--no-redact`, and a `redact` command for existing cassettes.
- Streamable HTTP transport for `record` (reverse proxy) and `replay` (server), including SSE and batches.
- Replays server-initiated requests (sampling, elicitation) and notifications in their recorded position.
- `auto` command and `MCPTAPE_MODE`.
- `replay --strict` and `--realtime`.
- `diff --all`, `--ignore`, `--ignore-tool`, `--markdown`.
- `inspect` command.
- GitHub Action (`action.yml`).
- Library API (`import ... from "@mcptape/cli"`).
- Cassette format 0.2 (adds `transport`, `server.url`, `redaction`).

## 0.1.0
- stdio `record`, `replay` and `diff`.
