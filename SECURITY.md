# Security

## Reporting a vulnerability
Please report vulnerabilities privately through GitHub's **Report a vulnerability** (Security → Advisories). Don't open a public issue. You can expect a first response within 5 business days.

## Fixed issues

**0.2.3 (affects 0.2.0 to 0.2.2, HTTP mode only: `record --http` and `replay --http`). stdio is not affected.**
- `record --http` could be made to send a request, including its `Authorization` header, to another host through a request path such as `//other.host/x`.
- Neither command checked `Origin` or `Host`, so a web page open on the same machine could send requests to them.

Upgrade to 0.2.3. If you recorded over HTTP with real credentials on an earlier version and other software or web pages could reach the port, consider rotating them.

## Cassettes hold sensitive data
Common secret formats are redacted by default, but redaction can miss things. Cassettes hold tool arguments and results, which can contain credentials, personal data or file contents. Treat cassettes like any other test fixture that might contain secrets: review them before committing.
