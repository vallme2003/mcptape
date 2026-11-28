# Changelog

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
