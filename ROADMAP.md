# Roadmap

Target: something agent teams at several companies can depend on, governed in the open, within 12 months.

## Done
- [x] stdio record / replay / diff (v0.1)
- [x] Redaction at record time: built-in secret patterns, `--redact`, `--redact-env`, `--redact-key`, and `mcptape redact` for existing cassettes
- [x] Replay of server-initiated requests (sampling, elicitation, roots) and notifications, in their recorded position
- [x] Streamable HTTP: record as a reverse proxy, replay as a server, including SSE responses and batches
- [x] `auto` mode with `MCPTAPE_MODE=record|replay|auto`
- [x] `replay --strict` (unmatched or unused calls) and `--realtime`
- [x] `diff --all`, `--ignore <path>`, `--ignore-tool`, `--json`, `--markdown`
- [x] `inspect`
- [x] GitHub Action with a job-summary report
- [x] Transport-independent `ReplaySession` library API

## Next (0–3 months)
- [ ] Publish to npm; worked examples for Claude Code, goose, and the MCP TypeScript and Python SDK clients
- [ ] Python package reading the same cassette format, with a pytest fixture
- [ ] Matchers you can configure per method (e.g. match `tools/call` on name only, or by a custom function)
- [ ] Replay the GET SSE stream (unsolicited server messages over HTTP)
- [ ] Record OAuth-protected HTTP servers end to end (the auth flow passes through today, but isn't replayed)

## 3–6 months: fits into CI
- [ ] Freeze cassette format 1.0 after feedback from at least three outside adopters
- [ ] PR comments from the action (in addition to the job summary)
- [ ] Converting cassettes to and from OpenTelemetry GenAI / MCP spans

## 6–12 months: multi-party project
- [ ] Maintainers from at least two organizations
- [ ] Conformance fixtures: cassettes for the reference MCP servers, usable by SDKs as test data
- [ ] Propose to the AAIF Technical Committee (Accuracy & Reliability working group)
