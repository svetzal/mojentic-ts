# Changelog

All notable changes to the Mojentic TypeScript implementation will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.0.1] - 2026-12-22

### Changed

- Biome replaces ESLint and Prettier for linting and formatting.

### Security

- `FilesystemGateway.read`, `write` and `findLinesMatching` refuse a file name that leaves
  the sandbox. Before, they checked only the directory. A file name with a folder that stays
  in the sandbox works as before.
- `FilesystemGateway` and the file tools refuse a path whose symbolic links lead outside the
  sandbox, also for new files and folders. Links that stay inside work.
- `listAllFiles`, `findFilesByGlob` and `findFilesContaining` skip links that lead outside,
  lead nowhere or form a cycle. They visit each directory once, so files in a linked
  directory are no longer listed a second time.
- Each pattern search of `FilesystemGateway` has a time limit for its matching. A search
  that passes it fails with a `TimeoutError`, which the tools return. The default is 1000 ms.
  Set `matchTimeoutMs` in the new second constructor argument to change it.
- `findFilesByGlob` gives a special meaning to `*` and `?` only. Regular expression syntax
  in a glob, such as `|` or `[ab]`, now stands for itself.
- `SharedWorkingMemory` keeps a `__proto__` key as plain data at every level. Such a key in
  model output could replace the prototype of the memory object.

## [4.0.0] - 2026-12-14

### Breaking changes and migration

1. **`OpenAIGateway` uses the OpenAI Responses API** (`/responses`). OpenAI's newer
   reasoning models accept function tools only there. **If your base URL or
   `OPENAI_API_ENDPOINT` points to another OpenAI-compatible server, add
   `{ api: 'chat_completions' }` as the third constructor argument.** That API gets
   the same requests as in 3.x, except for the reasoning changes below. The base URL
   and the model name never select the API. For OpenAI itself, on the Responses API:
   - `temperature`, `topP`, the penalties and `maxTokens` (as `max_output_tokens`)
     are sent for every model. Some models reject `temperature`, and the HTTP 400 is
     the error. Remove the setting for those models.
   - Each request sets `store: false`.
   - A truncated or refused completion is an error. `generate`, `generateObject` and
     `generateStream` give a `StreamEventError` with the reason
     `incomplete_completion`. 3.x gave the partial text.
   - The message of an HTTP error does not contain the response body. Read
     `GatewayError.body`.
   - `metadata` has the Responses fields. `metadata.created` and
     `metadata.system_fingerprint` are absent.
   - `recoveryCapabilities` has the entries of the Responses API.
2. **Reasoning effort is sent as you set it, on both OpenAI APIs.** `'disabled'` sends
   `none`, and `'xhigh'` sends `xhigh`. Both failed before. `'low'`, `'medium'` and
   `'high'` are sent for every model. 3.x dropped them with a warning for a model that
   it did not know as a reasoning model. Remove the setting for a model that does not
   support it. `'enabled'` still fails before the request. A `reasoningProfile`, or a
   message with `thinking`, now also fails before the request.
3. **The OpenAI model registry does not guess from a model's name.** `registerPattern`
   is removed. Use `registerModel` with the exact name. On Chat Completions, an
   unregistered model gets `max_tokens`, also when its name contains `o1`, `o3`, `o4`
   or `gpt-5`.
4. **`GatewayResponse.content` can be `null`**, when a response has no message.
   Change `response.content` to `response.content ?? ''` where you need a string.
5. **`ChatSession` and `IterativeProblemSolver` send no temperature unless you set
   one**, for every provider. 3.x sent `1.0`. Pass `temperature: 1` to keep the former
   value. OpenAI's newer reasoning models reject the field.

### Added

- The `api` option of `OpenAIGateway`, and `completionApi` on `LlmGateway`.
- `nativeItems` on `LlmMessage`, `GatewayResponse` and `StreamChunk`: the provider's own
  record of an assistant turn, with its encrypted reasoning. The broker always sends it
  back inside a tool loop, because without it the model loses its reasoning and the API
  does not report that. If you edit an assistant message, remove its `nativeItems`.
- `retainReasoning` on `ChatSession`. The session then keeps the whole turn, with its
  tool calls and results, for later user turns.
- `onAssistantMessage`, the last parameter of `LlmBroker.generate` and
  `generateStream`. It receives the final assistant message with its native items.
- `strict` on `FunctionDescriptor`, for the Responses API. The default is `false`.
- Response metadata reports reasoning that the API did not use, under
  `input_transformations`, and the gateway logs a warning.
- Trace events for LLM calls and responses record the OpenAI API under `metadata.api`.
  `LLMCallTracerEvent` has a new `metadata` field.
- Recovery capabilities for `/v1/responses`.
- An [OpenAI guide](docs/openai.md), and the live example
  `examples/openai_responses_tools.ts`.

### Changed

- The context size of a `ChatSession` includes the names and arguments of the tool
  calls that it keeps.

### Fixed

- `ChatSession` no longer starts a trimmed history with a tool result whose call was
  removed. Providers reject such a history.
- The broker no longer adds tool calls to the caller's history when it has no tools to
  run them.
- With recovery enabled, a successful response that contains `"error": null` is no
  longer reported as a provider error.
- The oMLX gateway now takes its request deadline from an internal
  `TimeoutSignalGateway`. The installed-package check stubs that clock
  boundary, so it passes again on Node.js 26. There, `AbortSignal.timeout()`
  uses the public timers that the check forbids. Runtime behaviour is unchanged.

### Security

- Raised the npm override for the dev-only transitive dependency `tar`
  (via `audify` → `cmake-js`) from `>=7.5.16` to `>=8.0.0`, moving it
  from 7.5.22 to 8.1.2 to remediate GHSA-25mm-r35j-6hgm and the related
  node-tar symlink-containment advisories (GHSA-mhqm-9wj8-w7r4,
  GHSA-jmj2-9c5q-vw73, GHSA-hqgx-p3r3-2cfg, GHSA-gvrf-jx37-rjv5,
  GHSA-6wwr-g865-f46r, GHSA-4pf9-5fpx-xmr6 and others fixed in 8.0.0).
  The latest `cmake-js` still declares `tar ^7.5.6`, so the override is
  needed. `cmake-js` only uses `tar.extract()`, which tar 8 still provides.
  The published package is unaffected.
- Updated the dev-only transitive dependency `cross-spawn` (via `eslint`
  and `jest` → `execa`) from 7.0.6 to 7.1.2 to remediate
  GHSA-ghv9-86vm-4v8m (and GHSA-m6qr-m48x-3xhh). Lockfile only; the
  published package is unaffected.
- Updated the dev-only transitive dependency `follow-redirects` (via
  `audify` → `cmake-js` → `axios`) from 1.16.1 to 1.16.3 to remediate
  GHSA-mrwp-f3q8-3g9p. Lockfile only; the published package is unaffected.
- Added npm overrides `glob >=14.0.2` and `minimatch >=11.0.1` so the
  dev-only Jest toolchain (`@jest/reporters`, `jest-config`, `jest-runtime`,
  `test-exclude`) resolves glob 14.0.6 (was 13.0.6 and 10.5.0) and
  minimatch 11.0.9 (was 10.2.6 and 9.0.9). This fixes GHSA-3g3m-2fjr-6pw4
  and GHSA-g3hv-75wg-m249. Jest 30.5.2 and test-exclude 8.0.0, the latest
  releases, still require `glob ^13`, so an override is needed for now.
  The published package is unaffected.

## [3.0.0] - 2026-10-18

### Added

- Explicit `CompletionConfig.reasoningProfile`, public `ReasoningProfile`,
  `QWEN3_8_REASONING_PROFILE` and `validateReasoningProfile`. Qwen3.8 accepts
  disabled/low/medium/xhigh and rejects enabled/high before HTTP across ordinary,
  structured and streaming calls, with recovery off/on. Selection never depends
  on a model-name fragment; omission creates no effort default. Profiles survive
  broker structured configuration and tool continuations without entering requests.
  History capability is validated when retention is requested. OpenAI registry adaptation and disabled/enabled/xhigh
  rejection remain unchanged, even with a permissive profile.

- Client-measured streaming latency for every maintained OpenAI, Ollama and oMLX
  legacy chunk/event path, with recovery on or off. Terminal evidence includes
  `request_duration_ms`; `time_to_first_token_ms` and `first_token_kind` identify
  the first content, thinking or tool-argument fragment and stay absent without
  a token. The monotonic clock starts at HTTP dispatch, ignores keepalives and
  empty deltas, and retains the first observation. Provider metrics retain their
  own names and units. Legacy broker/session streams still yield text; use
  gateway terminal chunks or broker events to inspect successful timing.

- Optional `LlmGateway.getModelContextWindow(model)` and the exported fallback helper
  return `Result<ModelContextWindow | null, Error>` with a positive `maxContextTokens`
  and exact `field` provenance. oMLX queries its authenticated models endpoint;
  Ollama queries `/api/show`, including the optional `modelNumCtx` parameter;
  OpenAI uses exact registry entries without network access. Unknown models get
  no guessed window. HTTP, transport and malformed responses return gateway errors.
- Pure `effectiveContextWindow(window, config)` calculates the Ollama upper bound
  using explicit `numCtx`, then `modelNumCtx`, capped by the advertised maximum.
  Unknown metadata returns `null`. Existing custom gateways need no changes;
  the fallback helper treats the absent optional method as not advertised.
  Metadata queries preserve completion request bytes and registry adaptation.

- Opt-in `CompletionConfig.retainReasoning` preserves completed native assistant
  tool-turn reasoning through ordinary and streamed broker continuation on Ollama
  and oMLX, separately from visible content and tool results. `LlmMessage.thinking`
  and `Message.assistant(content, toolCalls, thinking)` serialize as Ollama `thinking`
  or oMLX `reasoning_content`. oMLX requests `chat_template_kwargs.preserve_thinking`
  when enabled; server configuration may override it. Selected profiles reject
  unsupported history before HTTP. Structured requests use the same controls.
  Completed tool turns remain in the caller's message array after later failure;
  cancellation, malformed and incomplete streams never synthesize native history.
  Retention is off by default. Migration: opt in only on native-history providers,
  keep reasoning in `thinking`, and reuse the message array for completed tool history.
  OpenAI rejects `retainReasoning: true` with `ValidationError` (`field: retainReasoning`).

### Breaking changes

- `ReasoningEffort` exposes disabled, enabled, low, medium, high and xhigh.
  Ollama now sends boolean `think` only for disabled/enabled and exact named
  strings for the four levels; oMLX uses top-level `enable_thinking` only for
  boolean controls and `reasoning_effort` only for named levels. Omission sends
  no reasoning control. Migration: use `enabled` for boolean enablement rather
  than relying on a named level being coerced to true.
- OpenAI rejects disabled/enabled/xhigh before HTTP with `ValidationError`
  (`field: reasoningEffort`) on both reasoning and ordinary models under the
  3.0.0 rule, including recovery-enabled requests. Legacy streams yield one
  error result; event streams emit `request_failed` with the configuration
  error in `detail`. Omitted effort and Low/Medium/High registry adaptation
  remain unchanged. Migration: omit effort for model defaults or select a
  supported named level; OpenAI does not yet implement the 3.1 controls.
  OpenAI also rejects `retainReasoning: true` before dispatch; `false` or omission
  preserves its request behavior and excludes the oMLX history extension.

- OpenAI now forwards explicitly configured `topP`, `frequencyPenalty` and
  `presencePenalty` as `top_p`, `frequency_penalty` and `presence_penalty` on
  ordinary, structured and streaming requests, recovery resends and tool
  continuations. Zero is preserved; unset values are omitted. Previously these
  controls were silently dropped, so existing configurations can now change
  sampling or receive provider validation errors. Migration: remove these
  fields to retain provider-selected behavior, or keep them to apply the
  requested values. Temperature adaptation, output limits and reasoning
  behavior are unchanged by this correction.

- OpenAI and oMLX now omit unset `CompletionConfig.temperature` on ordinary,
  structured and streaming completions, including admitted recovery resends.
  Provider/model settings apply instead of the gateway's former `1.0` default.
  Migration: set `{ temperature: 1 }` explicitly to retain that request value.
  Explicit zero remains zero where supported; OpenAI's existing model registry
  adaptation still applies to caller-set values (for example, o3 rewrites zero
  to 1). Ollama continues to omit unset temperature and `numCtx`, preserving
  model/server settings. To choose the former cross-port context/sampling values,
  pass `{ temperature: 1, numCtx: 32768 }`; to bound output too, add
  `{ maxTokens: 16384 }`. Explicit choices override model/server settings.
  OpenAI's unused internal context fallback was removed; OpenAI and oMLX still
  send no context-size field. `ChatSession` retains its separately configured
  temperature default of 1; broker reporting fallbacks do not set outbound values.

- Removed `CompletionConfig.numPredict` and its Ollama precedence rule.
  Migration: replace `{ numPredict: 100 }` with `{ maxTokens: 100 }`; when both
  were present, put the intended limit in `maxTokens`. This is the sole output
  limit and is sent exactly once: Ollama `options.num_predict`, OpenAI chat and
  oMLX `max_tokens`, or OpenAI reasoning `max_completion_tokens`.
- Omitted `maxTokens` now sends no output-limit field on any maintained route,
  including structured output, streaming, recovery resends and tool follow-ups.
  OpenAI and oMLX no longer invent a 16,384-token ceiling. Provider/model limits
  apply; generations may run longer, looping output may continue longer, and
  OpenAI costs may rise. Reasoning models count hidden reasoning tokens against
  an explicit limit. Set `{ maxTokens: 16384 }` to preserve the old OpenAI/oMLX
  ceiling, or choose a suitable explicit cap. Sessions leave output limits to
  providers through their existing API. Sampling defaults, reasoning controls,
  recovery decisions, timing and error identities are unchanged by this correction.

- Invalid completion recovery policies now expose the public `RecoveryPolicyError`
  (`code: 'RECOVERY_POLICY_ERROR'`, safe `field`) across OpenAI, Ollama and oMLX.
  Migration: handle it in `Result.error` for ordinary/structured/chunk APIs,
  `StreamEventError.detail` for event streams, or catch it from sessions;
  replace checks for generic `RangeError` or message text. Static invalid policies
  fail before capture and HTTP. Custom jitter samples for every possible retry
  are validated and retained before HTTP, capture or lifecycle events, including
  invalid later samples. Migration: make custom jitter callbacks pure; sampling
  now precedes the first attempt. Valid endpoints and retry ordering are preserved.
- Opt-in recovery treats `length` termination as a terminal failure before
  structured parsing or tool dispatch. Migration: inspect `RecoveryError.failure`
  with `inspectRecoveryFailure`; `cause` is a `StreamEventError` with
  `reason: 'incomplete_completion'` and finish evidence `length`. No replay,
  partial tool execution or fabricated assistant history occurs. Streaming length
  evidence is retained even without a final SSE marker. Recovery-disabled calls
  retain their legacy behavior. Capture exceptions remain available by exact
  identity through explicit inspection. Broker catches preserve recovery error
  identity while keeping unrelated legacy wrapping behavior.

- Recovery gateway capabilities now use the exported `CompletionRecoveryCapabilities`
  interface instead of the literal type of `completionRecoveryCapabilities`.
  OpenAI, Ollama and oMLX expose all five amendment facilities with endpoint
  citations and inspection dates, including `exactAttemptTermination: 'unknown'`.
  Idempotency is `unsupported` for the inspected completion endpoints, which
  document no facility. `clientAbort` is now `unknown` for all three maintained
  endpoints: provider documentation inspected on 2026-10-17 does not clearly
  describe that facility. Node HTTP documentation alone does not justify
  `supported`. Handle unknown client-abort support when reading gateway
  capabilities; other capability values and the deprecated snapshot are unchanged.
  Local HTTP abort remains distinct from remote termination.
- Capability migration: read `gateway.recoveryCapabilities` and its `evidence`
  entries. Custom recovery gateways must add exact-attempt termination and all
  five evidence entries; support `unsupported` in idempotency handling.
  The generic exported constant retains its legacy shape and values, but is
  deprecated. Recovery execution and request encoding are unchanged.

- Recovery admission hooks that complete without an explicit decision, return an
  unexpected JavaScript value, or throw now stop with `admission_no_decision`
  and the matching lifecycle event, distinct from `admission_rejected`. Resend
  remains forbidden. Original HTTP failure identity and history are preserved;
  exceptions remain private through `inspectRecoveryFailure().admissionCause`.
- Migration: handle the new `RecoveryOutcome` and `RecoveryTransition` union
  member in exhaustive switches. Return `'reject'` for deliberate refusal and
  `'allow'` for permission; keep the promise pending while awaiting a decision.
  Cancellation, deadlines, absent hooks and explicit decisions retain their
  characterized behavior across OpenAI, Ollama and oMLX ordinary, structured and
  streaming calls, including broker and session propagation.

### Fixed

- Streaming first-token timing now recognizes nonempty legacy
  `function_call.arguments` fragments on OpenAI and oMLX. Recovery records tokens
  before awaiting response wire capture, preserving their observation time when
  capture delays, rejects or is cancelled, without delivering uncaptured output.

- Preserve an explicitly configured `ChatSession` temperature of `0` in `send`
  and `sendStream`, including recovery resends and tool follow-ups through
  OpenAI, Ollama and oMLX. Omitted temperature still defaults to `1.0`; nonzero
  values and existing recovery/history behavior are unchanged.

- Reject malformed HTTP weekday tokens in Retry-After dates. IMF-fixdate and
  asctime require HTTP short weekday names; RFC 850 requires full names.
  Invalid headers now preserve policy backoff instead of causing a false
  delay-ceiling refusal across OpenAI, Ollama and oMLX recovery paths.

- Recovery now accepts RFC 850 and asctime Retry-After dates alongside
  IMF-fixdate and integer seconds across OpenAI, Ollama and oMLX ordinary,
  structured and streaming entrypoints, including brokers and sessions. asctime
  is interpreted as UTC and RFC 850 years follow HTTP's 50-year rule. Parsed
  provider minima are preserved: dates beyond the delay ceiling or recovery
  budget refuse resend rather than falling back to jitter. Past dates retain
  zero remaining delay; absent/invalid values and recovery-disabled calls retain
  their existing behavior. No caller migration or version change is required.

### Documentation

- Replaced obsolete 2.1.0 release authorization with the binding coordinated
  3.0.0 authorization in `../RELEASE-3.0.0.md`. This correction changes no package
  versions and does not authorize publication.
- Replaced the incremental conformance record with a current parts 1–3 decision
  matrix and archived the historical evidence. Native reasoning efforts/profiles/
  retention and remaining request-default/shape gaps are explicitly unfinished.
- Added `npm run verify:package` to required gates and CI: build, pack and fresh
  install, compile public declarations and exercise production HTTP transports
  through installed public imports. Library self-validation supersedes obsolete
  prepublication counterpart-verification requirements; consumer adoption remains
  separate work after publication. No version or runtime behavior changed.

### Security

- Fixed FileManager sandbox containment to reject sibling directories whose names share the base path prefix when reading, writing, listing, or creating directories.

- Security: bumped transitive dev dependency `handlebars` (via `ts-jest`) from 4.7.9 to 4.7.10, fixing GHSA-xw65-4hp5-5hc7, GHSA-8r5x-fm3f-whwj and GHSA-p8wg-vrv2-v86f.

- Security: removed `sprintf-js` (GHSA-hp3w-g68c-fv3c) from the dev dependency tree by overriding `argparse` to `^2.0.1`. The advisory lists no patched `sprintf-js` release (`first_patched_version: null`, affects `<= 1.1.3`), and its only consumer was the unused `js-yaml@3` CLI pulled in by Jest coverage tooling.

## [2.1.0] - 2026-09-30

- Fixed: Ollama stream events retain usage and timing evidence reported before the terminal frame, including when later content is followed by a disconnect.

- Fixed: stopping a legacy OpenAI-compatible stream cancels its response body and releases the reader.

- Fixed: oMLX load and unload reject blank model ids before sending a request.

- Fixed: legacy OpenAI-compatible streams flush pending tool calls at `[DONE]` when the provider omits the tool finish frame. Calls already emitted at `finish_reason: "tool_calls"` are not repeated.

- Fixed: legacy OpenAI-compatible streams assign distinct ids to tool calls when the provider omits them, preventing separate calls from sharing a broker result.

- Fixed: `OllamaGateway` converts object arguments in tool calls to JSON strings for the broker, in both responses and streams. Assistant tool calls sent back to Ollama use object arguments. Tools now run instead of returning a JSON parse error.

- Fixed: OpenAI embedding averages weight each part by its token count. A short final part no longer has the same weight as a full 8191-token part. Single-part embeddings are unchanged.

- Upgraded TypeScript to 7.0.2. `npm run build` now runs the TypeScript 7 native compiler, installed as `@typescript/native` (`npm:typescript@^7.0.2`), against the new `tsconfig.build.json`. The `typescript` dependency is the `@typescript/typescript6` compatibility package, which keeps the TypeScript 6 API that ts-jest, ts-node and typescript-eslint still require. TypeScript 7 removed `moduleResolution: node10`, so `tsconfig.build.json` overrides the base config with `node16` module and resolution; package.json declares no `"type"`, so the published CommonJS output is unchanged.
- Add a single-response broker API for caller-owned context and native tool requests.
- Support explicit unlimited tool rounds while retaining finite defaults.
- The optional broker `toolContext` forwards cancellation and completion observations. Parallel concurrency must be a positive integer.
- Streaming requests forward the configured `responseFormat`. OpenAI streaming no longer rejects a JSON schema; it sends `response_format` exactly as a non-streaming request does. OpenAI requests now also send `{type: "json_object"}` for JSON mode without a schema and `{type: "text"}` for text. Ollama streaming sends `format`. The request records what was asked for; callers still validate the content.
- `LLMResponseTracerEvent` carries provider evidence: `usage`, `providerModel`, `finishReason` and `metadata` (each `null` when not reported). The broker fills them for ordinary and structured responses; `model` stays the configured model and usage is never estimated. `TracerSystem.recordLlmResponse` takes an optional `evidence` argument. `GatewayResponse` gains `metadata` (OpenAI: response id, created, system fingerprint; Ollama: `done_reason` and timings); new `CompletionUsage` and `FinishReason` types. The Ollama gateway's `generate` now reports `done_reason` as the finish reason (previously always `stop`). The legacy `generateStream` is unchanged.
- Add `LlmBroker.generateStreamEvents(messages, config?, { correlationId?, signal? })`: single-turn streaming that yields `LlmStreamEvent` values (`content`, then exactly one `completed` or `error`). Success requires `stop` plus the provider's terminal marker (OpenAI `[DONE]`, Ollama `done_reason: "stop"`); anything else is a `StreamEventError` whose `reason` names it (`incomplete_completion`, `incomplete_stream`, `provider_error`, `unexpected_tool_calls`, `invalid_stream_event`, `stream_events_unsupported`, `request_failed`, `cancelled`). `completed` and `incomplete_completion` carry `CompletionEvidence` (finish reason, usage, provider model, provider metadata). No tools, no retry, one request; breaking out of iteration or aborting the signal cancels it. `incomplete_stream` keeps any evidence that arrived before the end, and a non-2xx status is a `provider_error` carrying the status. An unsupported gateway yields one `stream_events_unsupported` error event and never throws. Stopping early traces the call without a response. Ollama servers too old to send `done_reason` cannot use this API. Implemented by `OpenAIGateway` and `OllamaGateway` through the new optional `LlmGateway.generateStreamEvents`; the broker traces the call at start and the response, with evidence, at the terminal event.

- Add `OMLXGateway` for [oMLX](https://github.com/jundot/omlx), an LLM server for Apple Silicon. It is configured by `host`, `apiKey` and `timeout` constructor arguments, falling back to `OMLX_HOST` (default `http://localhost:8000`; the gateway adds `/v1`), `OMLX_API_KEY` (bearer header only when set) and `OMLX_TIMEOUT` (milliseconds, default 600000, for every non-streaming request including model load). It composes the OpenAI message adapter and stream parsers but not the OpenAI model registry, so requests are never adapted per model: `max_tokens` is always sent, `reasoning_effort` passes through unchanged, and `num_ctx`/`num_predict` are not sent. `reasoning_content` maps to `thinking`. oMLX's extended usage object is kept, unchanged, in `metadata.usage`. When a JSON response format was requested and oMLX answers with a `Warning` header (grammar not enforced), the value goes to `metadata.response_format_warning` and a warning is logged. `generateStreamEvents` and `generateStream` both drop oMLX keep-alive frames (`model: "keepalive"`). New `loadModel(model)` and `unloadModel(model)` methods. `calculateEmbeddings` sends one request and throws `ValidationError` before any request when the model is missing. Example: `npm run example:omlx`.
- `GatewayError` gains an optional `body`, the provider's error response body exactly as received. `OMLXGateway` fills it.
- Fixed: `OpenAIGateway` and `OMLXGateway` dropped every image made by `imageContent()`. The OpenAI message adapter only sent images whose `image_url.url` was a local file path, so a data URI or an `http(s)` URL left the model with the text alone. Data URIs and `http(s)` URLs now pass through unchanged, and local file paths are still read and encoded as data URIs. Text and image items now keep the order they were given in, rather than all text first; a file that cannot be read is still logged and skipped.
- Fixed: `OpenAIGateway` and `OMLXGateway` sent a system or tool message with content items as empty content, so the model never saw its text. The OpenAI message adapter now joins the text items with a newline, as it does for user and assistant messages. Image items in a system or tool message are still not sent, because OpenAI accepts images only in user messages.
- Internal: the OpenAI gateway's request shaping, tool-call parsing and legacy stream parser moved to `openai-chat-protocol.ts` so other OpenAI-compatible gateways can share them. OpenAI behaviour is unchanged.

## [1.5.1] - 2026-06-16

### Maintenance

- Updated `@typescript-eslint` packages to 8.61.1
- Updated `eslint` to 10.5.0
- Updated `prettier` to 3.8.4

## [1.5.0] - 2026-05-21

### Added

- **Realtime Voice subsystem** (`src/realtime/`): `RealtimeVoiceBroker` and `RealtimeSession` siblings to `LlmBroker` for duplex audio/text sessions with parallel tool calling. Targets OpenAI's Realtime API via `OpenAIRealtimeGateway` over WebSocket.
  - Vendor-neutral `RealtimeEvent` union; raw events available via `session.rawEvents()`.
  - Server VAD and manual VAD (push-to-talk) turn detection.
  - Barge-in / manual interruption with configurable output policy (`drop` | `submit-completed-only` | `submit`).
  - Audio I/O as `AsyncIterable<Int16Array>` (PCM16, 24 kHz). Hardware-free — examples use WAV files.
  - `Symbol.asyncDispose` support for `await using` syntax.
  - Six runnable examples under `examples/realtime/`.
  - VitePress guide at `docs/realtime-voice.md`.
- **`ToolRunner` abstraction** (`src/llm/tools/runner.ts`): pluggable execution strategies for batches of tool calls.
  - `SerialToolRunner` — one-at-a-time (default for `LlmBroker`, preserves backward compatibility).
  - `ParallelToolRunner(maxConcurrency=4)` — bounded fan-out (default for `RealtimeVoiceBroker`).
  - Both honour `AbortSignal` for hard cancellation.
- **`LlmTool.run(args, ctx?)`** — optional second parameter exposes `ToolRunCtx.signal` so tools can opt in to cancellation. Existing tools that ignore the context continue to work unchanged.
- **`recordToolBatch` / `ToolBatchTracerEvent`** — aggregate per-batch tracer events so consumers can measure parallelism gains without joining per-call events.
- Example: `examples/parallel_tool_calls.ts`.
- OpenAI model registry: explicit entries for the GPT-5.4 and GPT-5.5 reasoning models (`gpt-5.4`, `gpt-5.4-mini`, `gpt-5.4-nano`, `gpt-5.5`, `gpt-5.5-pro`, plus dated snapshots) with their correct context windows (1.05M / 400K), 128K output limit, image input, and Chat Completions + Responses API support. Previously these fell through to pattern matching, which inferred only a generic reasoning profile with wrong token limits. Pattern mappings for `gpt-5.3`/`gpt-5.4`/`gpt-5.5` were also added so future dated snapshots still resolve to `REASONING`.

### Fixed

- Parallel tool timing test thresholds tightened to use 100 ms delays and 185 ms elapsed guard, making the test resilient to environment-load spikes while still detecting sequential fallback.

## [1.4.0] - 2026-05-11

### Added

- `maxToolIterations` option on `CompletionConfig` (default `10`) — bounds recursive tool-calling in both `generate` and `generateStream`; yields/throws a `ToolError` when the limit is reached. Previously `generateStream` could recurse without bound on repeated tool-call responses.
- Integration test exercising the OpenAI tool-calling round-trip at the HTTP boundary (assistant tool-call → tool result → final response), backed by a shared fixture set used across all four mojentic ports.

### Fixed

- OpenAI gateway adapter silently dropped tool-role messages — it checked the assistant-style `tool_calls` field on tool-role messages instead of `tool_call_id`, so the tool result was excluded from the next request and multi-turn tool calling failed on the second LLM call.
- OpenAI gateway adapter double-serialized tool-call `arguments` — `JSON.stringify` was applied to an already-serialized JSON string, corrupting tool-call round-trips.
- `SimpleRecursiveAgent` completion detection used substring matching for `DONE`/`FAIL`; it now requires a strict whole-string match (case-insensitive, trimmed), so prose containing those words no longer triggers premature completion.
- `AsyncDispatcher.waitForEmptyQueue` could return while agent handlers were still in flight; it now waits for both the queue to drain and all in-flight handlers to complete.
- Asynchronous event-handler errors in `SimpleRecursiveAgent` were swallowed, leaving `solve()` to hang until its timeout; handler errors now surface via a registered error handler (`onError`).
- `SharedWorkingMemory.getWorkingMemory()` returned a shallow copy, so nested mutations leaked back into the shared store; it now returns a deep copy.

## [1.3.1] - 2026-04-13

### Security

- Fixed path traversal vulnerability in `vite` (GHSA-4w7w-66w2-5vf9) via npm override pinning `vite>=6.4.2`
- Dependency audit confirms zero vulnerabilities in production dependencies

## [1.3.0] - 2026-04-11

### Changed

- Updated TypeScript to 6.0.2 and fixed `moduleResolution` deprecation warning
- Updated `typescript-eslint` to 8.58.0 and fixed ESLint config module type
- Updated ESLint to 10.1.0

### Fixed

- Fixed high-severity vulnerabilities in `flatted` and `picomatch`
- Fixed broken npm self-update step in publish workflow that prevented v1.2.5/v1.2.6 from publishing to npm

### Security

- Dependency audit confirms zero vulnerabilities in production dependencies

## [1.2.4] - 2026-03-17

### Security

- Updated dependencies to latest patch versions to address known security vulnerabilities
- Bumped `@typescript-eslint` ecosystem to 8.57.1
- Bumped `@types/node` to 25.5.0
- Dependency audit confirms zero vulnerabilities in production dependencies

## [1.2.3] - 2026-02-27

### Security

- Fixed high-severity ReDoS vulnerabilities in `minimatch` (GHSA-7r86-cg39-jmmj, GHSA-23c5-xmqv-rm74)
- Bumped `minimatch` 10.2.2 → 10.2.3
- Dependency audit confirms zero vulnerabilities

## [1.2.2] - 2026-02-26

### Security

- Updated dependencies to latest patch versions to address known security vulnerabilities
- Dependency audit confirms zero vulnerabilities in production dependencies

## [1.2.1] - 2026-02-22

### Security

- Updated `@types/node` to 25.3.0 resolving 66 transitive dependency updates
- Upgraded ESLint to v10 with flat config, resolving 31 known vulnerabilities
- Dependency audit confirms zero vulnerabilities in production dependencies

## [1.2.0] - 2026-02-05

### Added

- Reasoning effort control via `CompletionConfig.reasoningEffort` (`'low'` | `'medium'` | `'high'`)
  - Ollama gateway: maps to `think: true` parameter for extended thinking
  - OpenAI gateway: maps to `reasoning_effort` API parameter for reasoning models
- `thinking` field on gateway response for model reasoning traces (populated by Ollama)

## [1.1.0] - 2026-02-05

### Added

- API endpoint support flags on `ModelCapabilities`: `supportsChatApi`, `supportsCompletionsApi`, `supportsResponsesApi`
  - Indicates which OpenAI API endpoints each model supports (Chat, Completions, Responses)
  - Populated for all registered models based on endpoint audit data
- New models: `babbage-002`, `davinci-002`, `gpt-5.1-codex-mini`, `codex-mini-latest`

### Fixed

- `gpt-3.5-turbo-instruct` models now correctly flagged as completions-only (not chat-capable)

## [1.0.1] - 2026-02-01

### Added

- `ChatSession.sendStream()` method for streaming responses with automatic conversation history management
  - Yields content chunks in real-time as they arrive from the LLM via `AsyncGenerator<string>`
  - Automatically records user message and assembled assistant response in conversation history
  - Supports tool calling through broker's recursive streaming
  - Respects context window limits

## [1.0.0] - 2025-11-27

### 🎉 First Stable Release

This release marks the first stable version of Mojentic for TypeScript, released simultaneously across all four language implementations (Python, Elixir, Rust, and TypeScript) with full feature parity.

### Highlights

- **Complete LLM Integration Layer**: Broker, OpenAI + Ollama gateways, structured output, tool calling, streaming with recursive tool execution, image analysis, tokenizer, embeddings
- **Full Tracer System**: Event recording, correlation tracking, event filtering, broker/tool integration
- **Complete Agent System**: Base agents, async agents, event system, dispatcher, router, aggregators, iterative solver, recursive agent, ReAct pattern, shared working memory
- **Comprehensive Tool Suite**: DateResolver, File tools (8 tools), Task manager, Tell user, Ask user, Web search, Current datetime, Tool wrapper (broker as tool)
- **24 Examples**: Full example suite demonstrating all major features
- **Result Type Pattern**: Rust-inspired type-safe error handling throughout

### Added

- npm publishing configuration with proper package metadata
- Full feature parity with Python reference implementation

## [0.1.0] - 2025-01-11

### Added

#### Core Infrastructure

- Result type pattern inspired by Rust for type-safe error handling
- Comprehensive error hierarchy with `MojenticError`, `GatewayError`, `ToolError`, `ValidationError`, `ParseError`, and `TimeoutError`
- Helper functions for Result type: `Ok`, `Err`, `isOk`, `isErr`, `unwrap`, `unwrapOr`, `mapResult`, `mapError`

#### Data Models

- `LlmMessage` interface with support for System, User, Assistant, and Tool roles
- `Message` helper class for convenient message creation
- `ToolCall` interface for LLM function calling
- `CompletionConfig` interface for LLM configuration
- `GatewayResponse` interface for gateway responses
- `StreamChunk` interface for streaming responses

#### Gateway System

- `LlmGateway` interface defining the contract for LLM providers
- `OllamaGateway` implementation with full feature support:
  - Chat completions
  - Structured output (JSON mode)
  - Tool calling
  - Streaming support
  - Model listing
  - Message adaptation
  - Multimodal content (images) - structure in place, not fully tested

#### Tool System

- `LlmTool` interface for implementing custom tools
- `BaseTool` abstract class for convenient tool implementation
- `DateResolverTool` example tool for resolving relative date references
- JSON Schema support for tool parameters

#### LLM Broker

- `LlmBroker` class as the main interface for LLM interactions
- `generate()` method for text generation with automatic tool calling
- `generateObject()` method for structured output with JSON schema
- `generateStream()` method for streaming completions
- `listModels()` method for listing available models
- Automatic tool execution with configurable iteration limits

#### Examples

- `simple_llm.ts` - Basic text generation example
- `structured_output.ts` - JSON schema-based structured output example
- `tool_usage.ts` - Tool calling with automatic execution example

#### Testing

- Jest test framework configuration
- Unit tests for error handling
- Unit tests for message helpers
- Test coverage reporting

#### Documentation

- Comprehensive README.md with quick start guide
- API reference documentation
- Usage examples
- MIT License
- TYPESCRIPT.md implementation summary
- Updated PARITY.md to include TypeScript implementation

#### Development Tools

- TypeScript configuration with strict mode
- ESLint configuration with TypeScript rules
- Prettier configuration for code formatting
- Jest configuration for testing
- GitHub Actions CI/CD pipeline (4 parallel jobs):
  - Lint checking
  - Format checking
  - Build validation
  - Test execution with coverage

### Technical Details

- Minimum Node.js version: 18.0.0
- TypeScript version: 5.3.3
- Uses native `fetch` API (Node 18+)
- Uses `AsyncGenerator` for streaming
- Full type definitions for IDE support

### Notes

This is the initial release of Mojentic TypeScript, bringing the LLM integration framework to the JavaScript/TypeScript ecosystem. It's particularly well-suited for building VS Code extensions, Obsidian plugins, and Node.js applications with AI capabilities.

The implementation focuses on:

- Type safety with comprehensive TypeScript definitions
- Developer experience with excellent IDE support
- Reliability through Result type pattern for error handling
- Simplicity with a clean, intuitive API
- Flexibility for extension and customization

### Known Limitations

- OpenAI gateway not yet implemented (planned for v0.2.0)
- Anthropic gateway not yet implemented (planned for v0.2.0)
- ChatSession not yet implemented (planned for v0.2.0)
- Image analysis in Ollama gateway has structure but is not fully tested
- Limited test coverage (to be expanded in future releases)

### Future Roadmap

#### v0.2.0 (Near Future)

- OpenAI gateway implementation
- Anthropic gateway implementation
- ChatSession for conversation management
- Additional built-in tools
- Token counting utilities
- Expanded test coverage

#### v1.0.0 (Future)

- Agent system
- Event-driven architecture
- Tracer system for observability
- Embeddings support

---

[0.1.0]: https://github.com/svetzal/mojentic-ts/releases/tag/v0.1.0
