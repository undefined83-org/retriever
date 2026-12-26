# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately via GitHub **Private Vulnerability Reporting**:

- https://github.com/undefined83-org/retriever/security/advisories/new

Do **not** open public GitHub issues for security reports.

## Response Target

We aim to acknowledge reports within **72 hours** and coordinate a fix and advisory before public disclosure.

## In Scope

- `ingest_url` SSRF and outbound URL safety
- Collection and bearer-token ACL isolation (`read` / `write` / `provision` / `admin`)
- Generic OIDC, OAuth, and browser session handling
- File/PDF parsing and chunking limits
- MCP endpoint (`/mcp`) authorization and input validation
- Default self-hosting configuration (`docker-compose.yml`, `.env.example`)
