# KyooRouter

**Release: v0.1.0** · [Changelog](CHANGELOG.md) · [Release checklist](docs/release-checklist.md) · [Security audit](docs/security-audit.md)

Self-hosted AI gateway that puts many LLM providers behind one OpenAI/Anthropic-compatible API, with an admin dashboard for upstreams, routing, keys, quotas, logs, cache, and a playground.

Built with TypeScript, Node.js, Fastify, PostgreSQL (SQLite for local mode), React + Vite + Tailwind, and Docker Compose.

## Features

- **Compatible API surface**: `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/embeddings`, `GET /v1/models`, and `POST /v1/messages`.
- **Upstreams**: OpenAI, Anthropic, Google Gemini, and custom OpenAI-compatible endpoints. Multiple API keys per upstream, automatic key rotation, model discovery, connection testing, enable/disable.
- **Two-way protocol translation**: OpenAI Chat ↔ Anthropic ↔ Gemini through a canonical request/response/event model. Streaming SSE, tool calling, base64 image input, structured output (where the target supports it). Features that cannot be translated produce an explicit error instead of being dropped.
- **Routing**: model aliases with ordered targets; priority, round-robin, weighted (smooth weighted round-robin), cheapest, and lowest-latency strategies; exponential backoff retries; fallback; circuit breaker per provider; per-key cooldown on 429 honoring `Retry-After`; no fallback after a stream has started; client cancellation propagation.
- **Access & quotas**: admin/member roles, single-use invitations, client API keys (create, rotate, revoke, expiry, model allowlist), RPM/TPM rate limits, token and cost quotas per key, atomic reservations so concurrent requests cannot overrun quotas.
- **Observability**: per-request log (model, upstream, tokens, cost, latency, TTFT, status, fallback trace), dashboard charts, active request list, health/readiness endpoints. Prompt and response content are not stored in logs.
- **Cache**: opt-in exact-match cache, isolated per API key, TTL, encrypted at rest, purge per key from the dashboard/API.
- **Security**: upstream keys encrypted with AES-256-GCM using `MASTER_ENCRYPTION_KEY`; client keys stored only as HMAC-SHA-256 hashes and shown once; argon2id passwords; SSRF validation and DNS pinning for custom base URLs; strict input validation and log redaction.
- **Dashboard**: setup, login, overview, upstreams, models & aliases, API keys, users & invitations, logs, settings, playground.

## Requirements

- Node.js `>= 22.13` (uses the built-in `node:sqlite` module in local mode). Developed and tested on Node 26.15.1.
- PostgreSQL 16+ for server/Docker mode (or use SQLite locally).
- Docker + Docker Compose for container deployment.
- npm (workspaces are used; no pnpm/yarn required).

## Quick start — local (SQLite)

```bash
npm install
npm run init:env          # writes .env with random MASTER_ENCRYPTION_KEY, API_KEY_PEPPER, POSTGRES_PASSWORD
npm run build             # builds API and dashboard (dashboard assets are served by the API)
npm start                 # http://localhost:3000
```

Or during development:

```bash
npm run init:env
npm run dev                                  # API on :3000 using SQLite + tsx watch
npm run dev -w @kyoorouter/dashboard        # optional Vite dev server on :5173 with proxy to :3000
```

Open <http://localhost:3000>. On a fresh database you will be sent to the setup page to create the first administrator. There is no default admin account or password.

`npm run init:env` creates `.env` with mode `600`; it refuses to overwrite an existing file unless you pass `-- --force`.

## Quick start — Docker Compose (PostgreSQL)

```bash
npm run init:env
docker compose up --build
```

Open <http://localhost:3000> and complete the first-run setup. The API runs the database migrations automatically at startup and waits for the PostgreSQL health check. The dashboard is served by the same Fastify process on the same origin.

Verified with Docker 29.10.2, Docker Compose v5.8.1, and PostgreSQL 16.16: the image builds, both services become healthy, `/readyz` returns `{"status":"ready","db":"postgres"}`, first-run admin setup and API key creation work, and data/login survive an app container restart.

Notes:

- `.env` is **required** because the master encryption key must come from the environment. There is deliberately no default key checked into the repository.
- `docker-compose.yml` overrides the database to PostgreSQL and builds the dashboard before the API starts.
- Compose defaults `COOKIE_SECURE=false` so login works on `http://localhost`. Set `COOKIE_SECURE=true` in `.env` when serving over HTTPS.
- SQLite is the local-mode database; the Compose stack stores data in the `kyoo_pgdata` volume.
- If `host.docker.internal` or a private upstream is needed, set `ALLOW_PRIVATE_UPSTREAMS=true` (or list exact hostnames in `ALLOWED_UPSTREAM_HOSTS`). This weakens SSRF protection and is off by default.

## Configuration

Environment variables are validated at startup in `apps/api/src/config.ts`.

| Variable | Required | Default | Description |
|---|---|---|---|
| `MASTER_ENCRYPTION_KEY` | yes | — | 32 bytes as base64 or 64 hex chars. Used for AES-256-GCM of upstream keys and cache bodies. |
| `API_KEY_PEPPER` | recommended | master key hex | Pepper for HMAC-SHA-256 of client API keys. |
| `POSTGRES_PASSWORD` | Compose only | — | Password injected into the bundled PostgreSQL service. |
| `DATABASE_DRIVER` | no | `sqlite` (or `postgres` if `DATABASE_URL` is set) | `sqlite` or `postgres`. |
| `SQLITE_PATH` | no | `./data/kyoorouter.sqlite` | SQLite database file. |
| `DATABASE_URL` | Postgres only | `postgres://kyoorouter:kyoorouter@localhost:5432/kyoorouter` | PostgreSQL connection string. |
| `HOST` / `PORT` | no | `0.0.0.0` / `3000` | HTTP listen address. |
| `NODE_ENV` | no | `development` | Use `production` in deployments. |
| `LOG_LEVEL` | no | `info` (`silent` in tests) | Pino log level. |
| `COOKIE_SECURE` | no | `true` in production, otherwise `false` | Mark the session cookie `Secure`. Keep `false` only for plain-HTTP localhost. |
| `REQUEST_TIMEOUT_MS` | no | `120000` | Overall upstream wait budget and reservation TTL base. |
| `ALLOW_INSECURE_UPSTREAM_HTTP` | no | `false` | Allow `http://` custom base URLs (local development only). |
| `ALLOW_PRIVATE_UPSTREAMS` | no | `false` | Allow private/loopback custom upstream addresses. |
| `ALLOWED_UPSTREAM_HOSTS` | no | empty | Comma-separated exact hostnames allowed to resolve to private addresses. |
| `DASHBOARD_ENABLED` | no | `true` | Serve the built dashboard from `apps/dashboard/dist`. |
| `DASHBOARD_DIST` | no | `apps/dashboard/dist` | Override dashboard static directory. |

Router defaults (cache on/off, cache TTL, retry backoff, breaker thresholds, default max output tokens, etc.) can be changed at runtime on the **Settings** page after first start.

## Using the dashboard

1. **First-run setup**: create the admin email/password (argon2id).
2. **Upstreams**: add a provider (`openai`, `anthropic`, `gemini`, or `openai_compatible` + base URL), add one or more encrypted API keys, click **Test connection**, then **Fetch models**.
3. **Models & Aliases**: models are discovered from the upstream. Enter prices in **USD per 1M tokens** (input/output, optional cached input) and enable the model. Then create an alias (the public `model` name clients will call) and add targets in priority order; choose a routing strategy.
4. **API Keys**: create a client key. The secret is shown **once**. Configure expiry, allowed aliases, RPM/TPM, and token/cost quotas. Rotate (old secret becomes invalid immediately), revoke, or purge its cache here.
5. **Users**: invite members or admins. The invite link is shown once (no email sender is included).
6. **Playground**: run a prompt through any enabled alias using your session (no client API key needed).
7. **Logs / Overview**: inspect request metadata, token/cost/latency/TTFT, and per-attempt fallback traces.

## Client examples

Create an alias, e.g. `smart-default`, first. All generation requests require a client API key created on the **API Keys** page.

### OpenAI-compatible Chat Completions

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer $KYOO_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "smart-default",
    "messages": [{"role": "user", "content": "Halo, jelaskan apa itu LLM dalam satu kalimat."}],
    "max_tokens": 200
  }'
```

Streaming, tools, images, and structured output use the standard OpenAI fields; unsupported fields are rejected with `unsupported_parameter` / `unsupported_feature`.

```bash
curl -N http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer $KYOO_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"smart-default","stream":true,"messages":[{"role":"user","content":"Count to 3"}]}'
```

### OpenAI Responses and Embeddings

```bash
curl http://localhost:3000/v1/responses \
  -H "Authorization: Bearer $KYOO_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"smart-default","input":"Ringkas teks berikut: ...","max_output_tokens":200}'

curl http://localhost:3000/v1/embeddings \
  -H "Authorization: Bearer $KYOO_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"embedding-default","input":["teks satu","teks dua"]}'

curl http://localhost:3000/v1/models -H "Authorization: Bearer $KYOO_API_KEY"
```

`GET /v1/models` lists enabled **aliases** (the public model IDs).

### Anthropic-compatible Messages

```bash
curl http://localhost:3000/v1/messages \
  -H "x-api-key: $KYOO_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "smart-default",
    "max_tokens": 200,
    "messages": [{"role": "user", "content": "Halo dari protokol Anthropic."}]
  }'
```

### Official OpenAI SDK (pointed at KyooRouter)

```ts
import OpenAI from 'openai';

const client = new OpenAI({
  apiKey: process.env.KYOO_API_KEY!,
  baseURL: 'http://localhost:3000/v1',
});

const completion = await client.chat.completions.create({
  model: 'smart-default',
  messages: [{ role: 'user', content: 'Hello!' }],
});
console.log(completion.choices[0].message.content);

const stream = await client.chat.completions.create({
  model: 'smart-default',
  messages: [{ role: 'user', content: 'Stream this' }],
  stream: true,
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
```

### Official Anthropic SDK (pointed at KyooRouter)

```ts
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({
  apiKey: process.env.KYOO_API_KEY!,
  baseURL: 'http://localhost:3000',
});

const message = await client.messages.create({
  model: 'smart-default',
  max_tokens: 200,
  messages: [{ role: 'user', content: 'Hello!' }],
});
console.log(message.content);

const stream = client.messages.stream({
  model: 'smart-default',
  max_tokens: 200,
  messages: [{ role: 'user', content: 'Stream this' }],
});
for await (const event of stream) {
  if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') process.stdout.write(event.delta.text);
}
```

## Protocol translation & compatibility

Canonical model: `CanonicalRequest` / `CanonicalResponse` / `CanonicalEvent` in `apps/api/src/canonical.ts`. Ingress parsers live in `src/protocol/ingress.ts`; native response/SSE encoders live in `src/protocol/egress.ts`; upstream adapters live in `src/upstream/adapters.ts`.

| Capability | OpenAI upstream | Anthropic upstream | Gemini upstream | Custom OpenAI-compatible |
|---|---|---|---|---|
| Streaming SSE | yes | yes | yes | yes |
| Tool calling | yes | yes | yes | yes |
| Parallel tool calls / disable | yes / yes | yes / yes | yes / no (explicit error if disabled) | yes / yes |
| `tool_choice` auto/none/required/specific | yes | yes | yes | yes |
| Base64 image input | yes | yes | yes | yes |
| Image URL input | yes | no — explicit `unsupported_feature` | no — explicit `unsupported_feature` | yes |
| Structured `json_object` | yes | no — explicit error | yes | yes |
| Structured `json_schema` | yes | no — explicit error | yes | yes |
| Strict tool schemas | yes | no — explicit error | no — explicit error | yes |
| `top_k` | no — explicit error | yes | yes | no — explicit error |
| `seed` | yes | no — explicit error | yes | yes |
| Embeddings | yes | no — explicit error | yes | yes |

Additional behavior:

- Inputs are validated strictly. Unknown or unsupported request fields return `unsupported_parameter` / `unsupported_feature`; they are never silently ignored.
- `/v1/responses` supports the stateless subset: string/array input, instructions, function tools, `text.format`, and streaming. Stateful fields such as `previous_response_id`, `store: true`, `reasoning`, `include`, and background mode are rejected explicitly.
- Anthropic `cache_control`, extended thinking, and non-text system blocks are rejected explicitly.
- If no target supports a required feature, the request fails with a clear error listing the missing feature(s). If some targets support it, only those targets are considered; no target is attempted with degraded semantics.
- Prompt and response text are never written to request logs. When the cache is enabled, the response body is stored encrypted (AES-256-GCM) and isolated per API key.

## Routing, retries, breaker, cancellation

- **Alias** = public model name. Targets are ordered by `priority` (lower first) and each has a `weight`.
- **Strategies** (`model_aliases.strategy`):
  - `priority`: target order is the configured priority order.
  - `round_robin`: rotates the first target across requests using persisted state; remaining targets are the fallback order.
  - `weighted`: smooth weighted round-robin for the first choice; remaining targets sorted by weight/priority.
  - `cheapest`: sorts by estimated cost using input token estimate, effective max output tokens, and configured prices. Targets with unknown prices go last.
  - `lowest_latency`: sorts by average successful latency over the last 15 minutes; targets without samples go last.
- **Attempts**: retries network errors, timeouts, HTTP 408, 429, and 5xx with exponential backoff (`retryBaseMs * 2^(attempt-1)`, capped at `retryMaxMs`, small jitter). Total attempts and per-target attempts are capped in Settings.
- **429**: the key is put in cooldown for `Retry-After` (seconds or HTTP-date). Other keys are tried immediately. If no key is usable, the router waits only if the `Retry-After` delay fits `maxRetryAfterWaitMs` and the request budget; otherwise it falls back.
- **401/403** from an upstream cools that key down (10 min) and moves on.
- **Circuit breaker** is per provider: after `breakerFailureThreshold` consecutive failures it opens for `breakerCooldownMs`, then allows a half-open probe. 429s cool keys but do not trip the breaker.
- **Fallback** moves to the next target in the ordered list.
- **Stream commit gate**: once the first byte of the response stream has been written to the client, no fallback is attempted. If the upstream stream fails after that point, the router emits a protocol-native error event and marks the request `stream_interrupted`. A partial stream is never silently replaced by another provider's answer.
- **Client cancellation**: closing the client connection aborts the upstream fetch via `AbortSignal`, clears the reservation (or charges the reported usage), removes the active request, and logs `cancelled` / `client_closed`.

## Quotas, rate limits, and cache

- **RPM** is a fixed 60-second window counter. **TPM** is a fixed 60-second window with reservations.
- **Token/cost quota** is a lifetime quota per client key. Before calling an upstream, the router atomically reserves the worst-case input token bound + effective max output tokens, and the worst-case cost across all capable targets.
  - If `max_tokens` is omitted, the effective max output is lowered to what the remaining quota can afford.
  - If `max_tokens` is explicit and does not fit, the request gets `429 insufficient_quota`.
  - Concurrent reservations are serialized by `SELECT … FOR UPDATE` on PostgreSQL and by an in-process writer queue plus `BEGIN IMMEDIATE` on SQLite.
  - On completion, the reservation is settled to actual usage and the remainder is released. Failed requests before output release everything. If a stream fails or is cancelled after output and no usage was reported, the full reservation is charged so a cancelled stream cannot bypass quota.
  - Costs are computed from admin-configured USD-per-1M-token prices. A missing price means “unknown”, not zero. If a key has a cost quota and any candidate has no price, the request fails with `503 pricing_unknown`.
- **Cache**: disabled by default (`cacheEnabled=false` in Settings). Aliases can inherit, force on, or force off, and override TTL. Cache key is derived from the canonical request (model alias, messages, tools, response format, generation parameters, and requested `max_tokens`), scoped by `api_key_id`. Requests whose unspecified `max_tokens` had to be reduced to fit a quota are not cached. Only successful complete responses are stored. A cache hit consumes RPM only, not TPM or token/cost quota, and is logged with `cache_hit=true`, `usage_source=cache`, `cost_microusd=0`. Changing an alias clears its cache namespace; rotating a key clears that key's cache. Streaming responses are cached as canonical events and replayed as SSE.

## Security details

- **Upstream API keys**: AES-256-GCM (`v1.<iv>.<tag>.<ciphertext>`, 12-byte random IV, 16-byte tag, AAD binds the entity kind and key ID) using `MASTER_ENCRYPTION_KEY`. They are never returned by admin APIs.
- **Client API keys**: format `kr_<8 hex prefix>_<random secret>`. Only `HMAC-SHA-256(API_KEY_PEPPER, key)` plus the public prefix and last 4 characters are stored. The secret is returned once on create and rotate.
- **Passwords**: argon2id (`memoryCost=19456`, `timeCost=2`, `parallelism=1`).
- **Sessions/invitations**: random 256-bit tokens; only SHA-256 token hashes are stored. Session cookie is `HttpOnly; SameSite=Strict` (+ `Secure` when `COOKIE_SECURE=true`). Invitations are single-use and expire after 7 days.
- **CSRF**: SameSite=Strict cookies plus an Origin/Host check on mutating `/api/*` requests when an Origin header is present.
- **SSRF**: custom base URLs must be http(s), without credentials. DNS results are validated to be public unicast only; blocked ranges include private, loopback, link-local, metadata (`169.254.169.254`), CGNAT, multicast, ULA, unspecified, and IPv4-mapped private addresses. Connections are pinned to the validated IP with a custom undici lookup, redirects are disabled, and `https` is enforced unless `ALLOW_INSECURE_UPSTREAM_HTTP=true`. Official OpenAI/Anthropic/Gemini base URLs are fixed and cannot be overridden from the dashboard.
- **Logging hygiene**: Fastify redacts `authorization`, `x-api-key`, `cookie`, and `set-cookie`; request bodies are never logged and access-log URLs are stripped of query strings. Invitation links put the token in the URL fragment (`/invite#token=...`), so it is not sent in an HTTP request line or referrer. Upstream error bodies are never stored or returned; only `upstream error (<status>)` and a normalized code are kept, and bodies are read with a 64 KB limit.
- **Browser hardening**: `Cache-Control: no-store` on `/api/*` and `/v1/*`; CSP, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and HSTS when `COOKIE_SECURE=true`. Mutating `/api/*` requests with a cross-origin `Origin` are rejected.
- **Validation**: strict allowlists for request fields and types; body limit 25 MB; dashboard login failure rate limiting with equalized unknown-email verification. The full audit is in [`docs/security-audit.md`](docs/security-audit.md).

## Database

Migrations live in `apps/api/src/migrations.ts` and are applied automatically at startup (`migrateDb`). Dialect-specific storage uses `BIGINT` on PostgreSQL and `INTEGER` on SQLite. Main tables:

- `users`, `invitations`, `sessions`
- `api_keys`, `quota_reservations`, `rate_limit_windows`
- `providers`, `provider_api_keys`, `provider_models`
- `model_aliases`, `alias_targets`, `routing_state`, `circuit_breakers`
- `requests`, `request_attempts`
- `cache_entries`, `settings`, `audit_logs`

SQLite runs in WAL mode with `busy_timeout=10000`, `foreign_keys=ON`, and a single-process writer queue. PostgreSQL uses `SELECT ... FOR UPDATE` for quota rows and an advisory lock while running migrations.

## Testing

```bash
npm test                               # unit tests (SQLite)
npm run test:integration             # integration tests (mock upstreams + official SDKs)
npm run test:all -w @kyoorouter/api  # all API tests
npm run typecheck                    # API + dashboard TypeScript

# Run the integration tests against PostgreSQL instead of SQLite.
# The harness creates and drops one temporary database per test file, so the
# role needs CREATEDB (or superuser). Point it at a disposable server/database.
TEST_DATABASE_URL='postgres://postgres:postgres@127.0.0.1:5432/postgres' \
  npm run test:all -w @kyoorouter/api
```

When `TEST_DATABASE_URL` is set, `createHarness` creates a uniquely named database for each test file, applies the PostgreSQL migrations, runs the same tests, and drops the database afterwards. The current suite is 13 test files / 80 tests; it passes both on SQLite and with all integration harnesses running against PostgreSQL 16.16.

The test suite covers:

- **Unit**: ingress parsing/translation for OpenAI Chat, OpenAI Responses, Anthropic Messages, embeddings; egress JSON and SSE encoders for all three protocols; SSE parser edge cases; capability checks; routing strategies; AES-GCM/tamper/AAD; API key hashing; SSRF address/URL validation and rebinding; quota reservations, concurrent admission, RPM/TPM, cost quota, unknown prices, expiry.
- **Integration with a mock upstream** (`apps/api/test/helpers/mock-upstream.ts`):
  - OpenAI-compatible, Anthropic, and Gemini happy paths, non-streaming and streaming.
  - Cross-protocol translation: Anthropic ingress → Gemini upstream, OpenAI ingress → Anthropic upstream, OpenAI ingress → Gemini upstream, Anthropic → OpenAI, Anthropic tool_result history, base64 images, structured output, embeddings, `/v1/models`, `/v1/responses`.
  - 429 with `Retry-After` key rotation and cooldown; honoring `Retry-After` with a single key; 500 retry/backoff/fallback; provider timeout fallback; circuit breaker opening; mid-stream disconnect with **no fallback**; client cancellation observed by the mock upstream with reservation release.
  - Concurrent token quota admission; reservation release on failure; RPM limit; cost quota and unknown price; cache isolation per key, streaming cache replay, TTL expiry, purge, no clear-text content in logs/cache, no caching of failures.
  - API key allowlist, rotation, expiry, revocation; invitation and member/admin permission separation; upstream key material never returned.
  - Dashboard static serving, SPA fallback, liveness/readiness.
- **Official SDKs**: `openai` for chat completions, streaming, tools, and `/v1/responses`; `@anthropic-ai/sdk` for messages and streaming.
- **Optional live smoke**: `KYOO_API_KEY=kr_... KYOO_MODEL=<alias> node scripts/live-smoke.mjs` against a running deployment.

## Known limitations and verification notes

- **Live provider APIs were not called** during development because no provider credentials were provided. Adapters follow the official docs listed in `docs/provider-notes.md` and are tested against a wire-format mock upstream plus the official OpenAI/Anthropic SDKs pointed at the router. Run the live smoke script with your own keys to verify a specific provider/model.
- **PostgreSQL and Docker Compose** were verified after their installation in the release environment: the PostgreSQL integration run passed (13 files / 80 tests, with integration harnesses on PostgreSQL 16.16), and `docker compose up --build -d` ran the app against the bundled PostgreSQL service. The default local test run still uses SQLite, so both dialects are covered.
- **Security audit (2026-12-28)**: see [`docs/security-audit.md`](docs/security-audit.md) for findings, fixes, evidence, and residual risks. No Critical/High issue remained open; one Medium trust-model limitation (member self-service) is documented.
- The dashboard is built and served successfully, and all dashboard APIs are covered by integration tests; browser automation (Playwright) was not part of this run.
- No email sender is included: invitations return a one-time link that an admin copies manually.
- Redis is not required and is not on the critical path; all coordination state is in the database.
- Model prices are not shipped and never invented; configure them in the dashboard before using cost quotas or the cheapest strategy.
- Structured output is not emulated for Anthropic upstreams; it is rejected with a clear error.

## Official references

- OpenAI API reference: <https://platform.openai.com/docs/api-reference>
- OpenAI Chat Completions: <https://platform.openai.com/docs/api-reference/chat/create>
- OpenAI Responses: <https://platform.openai.com/docs/api-reference/responses/create>
- Anthropic Messages: <https://docs.anthropic.com/en/api/messages>
- Google Gemini generateContent: <https://ai.google.dev/api/generate-content>
- Google Gemini models: <https://ai.google.dev/api/models>
- Details and access date are in [`docs/provider-notes.md`](docs/provider-notes.md).
