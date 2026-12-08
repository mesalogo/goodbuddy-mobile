# Direct model text transport

A small foreground OpenAI-compatible Chat Completions client. It accepts caller-owned messages and ephemeral credentials and yields text/reasoning deltas and explicit finish reasons. No UI, account setup, credential persistence, automatic retries, tool execution, durable execution ownership or provider-specific protocol is implemented here.

- `openai-endpoint.ts` is copied unchanged from GoodBuddy Desktop `src/main/agent/openai-endpoint.ts` at [ba9de2ac](https://github.com/mesalogo/goodbuddy/tree/ba9de2acb9d4636d42c701f0c4a7023cc5b197ed); the adjacent LICENSE preserves the upstream notice for that code.
- `sse-data.ts` frames UTF-8 decoded SSE text across arbitrary chunks, with per-event bounds.
- `direct-chat.ts` accepts an injected Fetch-compatible transport, validates the narrow text request, and distinguishes completed output from truncation, filtering, protocol errors, cancellation and unexpected disconnect. It requires an explicit recognized finish reason and a framed `[DONE]` marker. Providers that omit this marker are currently treated as interrupted rather than silently completed. Tool calls and other unsupported structured output fail explicitly. The consumer can preserve already emitted deltas; a terminal event is not evidence of a real-world task outcome.
- Connection URLs may contain gateway query parameters, but URL userinfo is rejected; API keys over HTTP require explicit opt-in. No provider response body or raw network exception is copied into error messages. The fetch adapter must honor abort and redirect policy.
- Desktop supports additional provider protocols and custom request settings; those are not silently claimed by this text slice. Native Expo fetch, TextDecoder streaming/fatal behavior, URL, AbortSignal and ReadableStream behavior require platform verification before the app wires this module into its UI.

Run `node --experimental-strip-types --test tests/*.test.mjs` on Node 22+. Tests include a real loopback HTTP connection without a paid API account, injected byte-fragmented streams, cancellation, truncated responses and history integration. This is not device or live-model acceptance.
