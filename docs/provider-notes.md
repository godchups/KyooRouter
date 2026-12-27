# Provider notes

Official documentation was checked on **2026-12-27** before writing the adapters.
No model IDs, model lists, or prices are hard-coded in KyooRouter. Models are fetched
from each upstream and prices must be entered by an administrator in the dashboard.

## OpenAI

- API home: <https://platform.openai.com/docs/api-reference>
- Chat Completions: <https://platform.openai.com/docs/api-reference/chat/create>
  - `POST /chat/completions` under the configured base URL
  - `Authorization: Bearer <key>`
  - `messages`, `tools`, `tool_choice`, `response_format`, `stream`, `max_completion_tokens`
- Responses: <https://platform.openai.com/docs/api-reference/responses/create>
- Embeddings: <https://platform.openai.com/docs/api-reference/embeddings/create>
- Models: <https://platform.openai.com/docs/api-reference/models/list>
- Default base URL used by the adapter: `https://api.openai.com/v1`

The adapter uses `max_completion_tokens` for native OpenAI upstreams and `max_tokens`
for custom OpenAI-compatible upstreams. When streaming, it requests
`stream_options.include_usage` from native OpenAI upstreams.

## Anthropic

- Messages: <https://docs.anthropic.com/en/api/messages>
  (redirects to `https://platform.claude.com/docs/en/api/messages`)
  - `POST /v1/messages` under the configured base URL
  - Headers `x-api-key` and `anthropic-version: 2023-06-01`
  - `system`, `messages`, `tools`, `tool_choice`, `stop_sequences`, `stream`, `max_tokens`
- Models list: <https://docs.anthropic.com/en/api/models-list>
- Default base URL used by the adapter: `https://api.anthropic.com`

The adapter uses the native Messages SSE events (`message_start`, `content_block_start`,
`content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`, `error`).

Anthropic upstreams do not expose embeddings. Structured output is rejected explicitly
by the capability check instead of silently degrading to plain text prompting. Image URL
sources are also rejected by the capability check; base64 image input is translated.

## Google Gemini

- Generate content: <https://ai.google.dev/api/generate-content>
  - `POST /v1beta/models/{model}:generateContent`
  - `POST /v1beta/models/{model}:streamGenerateContent`
  - Header `x-goog-api-key`
- Models list: <https://ai.google.dev/api/models>
- Embeddings: <https://ai.google.dev/gemini-api/docs/embeddings>
- Default base URL used by the adapter: `https://generativelanguage.googleapis.com`

The adapter maps canonical messages to Gemini `contents` (`user` / `model`),
`systemInstruction`, `tools[].functionDeclarations`, `toolConfig.functionCallingConfig`,
`generationConfig`, `inlineData` for base64 images, and `functionResponse` for tool
results. Gemini `functionCall` responses get generated call IDs; tool results are matched
to earlier calls by function name.

## Custom OpenAI-compatible

Custom endpoints use the same adapter as OpenAI, with a mandatory base URL. Base URLs are
validated before every connection: only http(s), no embedded credentials, public unicast
addresses after DNS resolution (private, loopback, link-local, metadata, CGNAT, ULA and
IPv4-mapped addresses are rejected), DNS pinned to the validated address, and redirects
disabled. Private targets require `ALLOW_PRIVATE_UPSTREAMS=true` or an exact host in
`ALLOWED_UPSTREAM_HOSTS`; plain HTTP additionally requires
`ALLOW_INSECURE_UPSTREAM_HTTP=true`.

## Live verification

Unit and integration tests use a local mock upstream that implements these wire formats;
the official OpenAI and Anthropic SDKs are pointed at the router. No live provider API was
called during development because no provider credentials were supplied. Use
`scripts/live-smoke.mjs` with real credentials to verify a deployment.
