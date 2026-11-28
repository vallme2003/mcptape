# Security

## Reporting a vulnerability
Please report vulnerabilities privately through GitHub's **Report a vulnerability** (Security → Advisories). Don't open a public issue. You can expect a first response within 5 business days.

## Cassettes hold sensitive data
A cassette stores MCP traffic verbatim, including tool arguments and results, which can contain credentials, personal data or file contents. Treat cassettes like any other test fixture that might contain secrets: review them before committing. Redaction at record time is planned (see ROADMAP.md).
