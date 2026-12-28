# Changelog

All notable changes to KyooRouter are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Security

- Full security audit completed (see [`docs/security-audit.md`](docs/security-audit.md)).
- First-run setup is now atomic across concurrent requests (transaction + PostgreSQL advisory lock).
- Upstream error bodies are never persisted or returned; only `upstream error (<status>)` and a normalized error code are kept.
- Invitation links use the URL fragment (`/invite#token=...`), keeping tokens out of HTTP request lines, access logs, and referrers; access-log URLs are query-stripped.
- `Cache-Control: no-store` is set on `/api/*` and `/v1/*` responses.
- Baseline browser security headers (CSP, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, optional HSTS) are set.
- The last active administrator cannot be demoted or disabled.
- Login timing is equalized for unknown emails and stale in-memory failure entries are pruned.
- Upstream error bodies are read with a 64 KB limit; custom upstream base URLs with query strings are rejected.
- Regression tests added for cross-member IDOR, CSRF origin checks, concurrent setup, last-admin protection, upstream error-body privacy, no-store headers, and security headers.

### Documentation

- PostgreSQL 16 and Docker Compose verification recorded as completed.
- Current test suite: 13 files / 80 tests, passing on SQLite and PostgreSQL.

## [0.1.0] - 2026-12-27

First release.

### Added

- **Gateway API**
  - `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/embeddings`,
    `GET /v1/models`, and `POST /v1/messages`.
  - OpenAI-compatible and Anthropic-compatible JSON and SSE responses.
  - Canonical request/response/event model with two-way translation between
    OpenAI, Anthropic, and Gemini wire formats.
  - Streaming, tool calling, tool results, base64 image input, structured
    output, and embeddings where supported by the selected upstream.
  - Explicit `unsupported_feature` / `unsupported_parameter` errors when a
    request cannot be translated without losing behaviour.
- **Upstream management**
  - OpenAI, Anthropic, Google Gemini, and custom OpenAI-compatible adapters.
  - Multiple API keys per upstream, automatic key selection/rotation, key
    cooldown, model discovery, connection testing, and enable/disable controls.
- **Routing and resilience**
  - Model aliases with ordered targets and weights.
  - Priority, round-robin, smooth weighted round-robin, cheapest, and lowest
    latency strategies.
  - Exponential backoff retries, provider fallback, per-provider circuit
    breaker, and 429 key cooldown honoring `Retry-After`.
  - No fallback after a response stream has been committed to the client.
  - Client cancellation propagated to the upstream request.
- **Access, quotas, and usage**
  - Admin/member roles, single-use expiring invitations, and session login.
  - Client API keys with create, rotate, revoke, expiry, model allowlists,
    RPM/TPM limits, and token/cost quotas.
  - Atomic quota reservations across concurrent requests on SQLite and
    PostgreSQL.
- **Observability and cache**
  - Per-request metadata logs: model, upstream, tokens, cost, latency, TTFT,
    status, cache hit, and per-attempt fallback trace.
  - Dashboard overview with aggregate statistics and charts, active request
    list, and health checks.
  - Opt-in exact-match response cache, isolated per API key, with TTL,
    encrypted storage, SSE replay, and per-key purge.
- **Dashboard**
  - First-run administrator setup, login, overview, upstreams, models and
    aliases, API keys, users and invitations, logs, settings, and playground.
- **Security**
  - Upstream API keys encrypted at rest with AES-256-GCM using
    `MASTER_ENCRYPTION_KEY`.
  - Client API keys stored as HMAC-SHA-256 hashes and shown only once.
  - Passwords hashed with argon2id.
  - SSRF protection for custom upstream base URLs: public-unicast validation,
    DNS pinning, redirects disabled, private host opt-in.
  - Strict request validation, log redaction, and Origin checks for mutating
    dashboard requests.
- **Deployment and documentation**
  - Multi-stage `Dockerfile`, `docker-compose.yml` with PostgreSQL,
    `.env.example`, `scripts/init-env.mjs`, and `scripts/live-smoke.mjs`.
  - README with installation, configuration, API/SDK examples, routing and
    quota semantics, testing, and known limitations.
  - Provider documentation references and access date in
    `docs/provider-notes.md`.
- **Verification**
  - Unit tests for protocol translation, SSE parsing, routing strategies,
    encryption, API key hashing, SSRF validation, and quota concurrency.
  - Integration tests with a mock upstream covering 429 + `Retry-After`,
    500 retries, timeouts, mid-stream disconnects, circuit breaker, client
    cancellation, quota races, cache isolation, API key lifecycle, and
    role permissions.
  - Tests using the official `openai` and `@anthropic-ai/sdk` packages pointed
    at the router.
  - Final verification for this release: typecheck and build pass; 11 test
    files / 70 tests pass on SQLite, and the same 11 files / 70 tests pass with
    all integration harnesses running against PostgreSQL 16.16 via
    `TEST_DATABASE_URL`.
  - Docker Compose verified with Docker 29.10.2 / Compose v5.8.1: image build,
    PostgreSQL 16 health, app startup, `/readyz` → `{"status":"ready","db":"postgres"}`,
    first-run admin setup, API key creation, and login persistence across an app
    container restart.

### Known limitations in 0.1.0

- Live provider APIs were not called during development because no provider
  credentials were supplied. Adapters were tested against a wire-format mock
  upstream and the official OpenAI/Anthropic SDKs pointed at the router.
- Browser automation (Playwright) for the dashboard is not included.
- Anthropic upstreams do not support structured output, image URL input, or
  embeddings through this router; these are rejected explicitly.
- OpenAI Responses stateful features (`previous_response_id`, `store: true`,
  background mode, reasoning/include) are not supported and are rejected.
- Redis is not required and not used in the critical path.
- No email sender is included; invitation links are shown once for manual
  sharing.

[0.1.0]: https://github.com/godchups/KyooRouter/releases/tag/v0.1.0
