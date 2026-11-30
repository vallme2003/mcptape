# Security

## Reporting a vulnerability
Please report vulnerabilities privately through GitHub's **Report a vulnerability** (Security → Advisories). Don't open a public issue. You can expect a first response within 5 business days.

## Fixed issues

**0.3.1 (affects 0.2.0 to 0.3.0, all transports).** Key-based redaction (`password`, `api_key` and so on) didn't look inside JSON that a tool returned as text, which is how many tools return it. Secrets in the server's command line (`--token abc`, `postgresql://user:password@host`) weren't recognized either. Such values were saved unless they also matched a known secret pattern. Run `mcptape redact <cassette>` with 0.3.1 on cassettes you keep. If you shared one that held a secret this way, rotate that secret.

**0.2.3 (affects 0.2.0 to 0.2.2, HTTP mode only: `record --http` and `replay --http`). stdio is not affected.**
- `record --http` could be made to send a request, including its `Authorization` header, to another host through a request path such as `//other.host/x`.
- Neither command checked `Origin` or `Host`, so a web page open on the same machine could send requests to them.

Upgrade to 0.2.3. If you recorded over HTTP with real credentials on an earlier version and other software or web pages could reach the port, consider rotating them.

Not a leak, but relevant if you use replay to test how an agent handles credentials: before 0.3.2, a replayed call with a different secret in a redacted field could match the recorded one. See the [changelog](CHANGELOG.md).

## Cassettes hold sensitive data
Common secret formats are redacted by default, but redaction can miss things. Cassettes hold tool arguments and results, which can contain credentials, personal data or file contents. Treat cassettes like any other test fixture that might contain secrets: review them before committing.
