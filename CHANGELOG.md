# Changelog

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
