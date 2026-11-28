# Roadmap

Target: something agent teams at several companies can depend on, governed in the open, within 12 months.

## 0–3 months: useful on its own
- [x] stdio record / replay / diff (v0.1)
- [ ] **Redaction**: `--redact` patterns and env-var values, replaced with stable placeholders at record time
- [ ] Replay server-initiated requests: sampling, elicitation, roots
- [ ] Notifications in diffs (`notifications/tools/list_changed`, progress)
- [ ] `mcptape diff --ignore <jsonpath>` for fields that are expected to vary (timestamps, ids)
- [ ] Publish to npm; examples for Claude Code, goose, and the MCP TypeScript and Python SDK clients

## 3–6 months: fits into CI
- [ ] Streamable HTTP transport (record as a reverse proxy)
- [ ] GitHub Action: record, diff against the committed golden cassette, comment on the PR
- [ ] Python package exposing the same cassette format, for pytest fixtures
- [ ] Freeze cassette format 1.0 after feedback from at least three outside adopters

## 6–12 months: multi-party project
- [ ] Maintainers from at least two organizations
- [ ] Conformance fixtures: cassettes for the reference MCP servers, usable by SDKs as test data
- [ ] Align the event schema with OpenTelemetry GenAI / MCP semantic conventions so cassettes and traces convert both ways
- [ ] Propose to the AAIF Technical Committee (Accuracy & Reliability working group)
