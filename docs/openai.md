# OpenAI

OpenAI has two APIs for completions. `OpenAIGateway` uses the Responses API unless you select Chat Completions.

| `api` option | Endpoint | Use it for |
| ------------ | -------- | ---------- |
| `'responses'` (default) | `/responses` | OpenAI |
| `'chat_completions'` | `/chat/completions` | Another server that has only Chat Completions |

OpenAI's newer reasoning models accept function tools only on the Responses API.

## Select the API

```typescript
import { LlmBroker, OpenAIGateway } from 'mojentic';

const openai = new LlmBroker('gpt-6.2-sol', new OpenAIGateway());

const compatible = new LlmBroker(
  'my-model',
  new OpenAIGateway('key', 'https://llm.example.com/v1', { api: 'chat_completions' })
);
```

Select `'chat_completions'` when the base URL points to an OpenAI-compatible server without `/responses`. The base URL does not change which API the gateway uses, and neither does the model name. A request that fails is never sent to the other API. An unknown `api` value throws a `ValidationError` when you create the gateway. For oMLX, use [its own gateway](/api/gateways#omlxgateway).

The two APIs share the API key, the base URL, embeddings, model lists and context-window lookup.

| Environment variable | Default | Meaning |
| -------------------- | ------- | ------- |
| `OPENAI_API_KEY` | none | The API key |
| `OPENAI_API_ENDPOINT` | `https://api.openai.com/v1` | The base URL |

## What each API receives

| `CompletionConfig` | Responses | Chat Completions |
| ------------------ | --------- | ---------------- |
| `maxTokens` | `max_output_tokens`, which includes reasoning tokens | `max_tokens`, or `max_completion_tokens` for a registered reasoning model |
| `temperature` | sent | sent. A registered model with fixed temperatures gets `1.0`, or no value |
| `topP`, `frequencyPenalty`, `presencePenalty` | sent | sent |
| `reasoningEffort` | `reasoning.effort` | `reasoning_effort` |
| `responseFormat` | `text.format` | `response_format` |
| `retainReasoning` | accepted | rejected before the request |
| `topK`, `numCtx`, `stop` | not sent | not sent |

On Responses, the gateway sends each control that you set, for every model. It does not use the [model registry](/api/openai-model-registry). A model can reject a control. For example, `gpt-6.2-sol` rejects `temperature`. The provider's HTTP 400 is then the error.

On both APIs, `'disabled'` sends the effort `none`. The values `'low'`, `'medium'`, `'high'` and `'xhigh'` send their own names. OpenAI has no equivalent of `'enabled'`, so it fails before the request with a `ValidationError`.

Requests to Responses always set `store: false`. Mojentic sends `strict: false` for each response schema, and for each tool whose descriptor does not set `strict`. Without `strict`, the API changes or rejects ordinary schemas.

## Reasoning between requests

A Responses answer contains the model's reasoning in encrypted form. The model can use it in the next request only if that request repeats the answer's items, unchanged and in order. If an item is missing, the API continues without the reasoning, and usually does not report it.

Mojentic keeps the items in `nativeItems`, on `GatewayResponse` and `LlmMessage`:

- `LlmBroker` always sends them back inside a tool loop. There is no setting.
- `ChatSession` keeps them across user turns when you set `retainReasoning: true`. See [Chat Sessions](/chat-sessions#openai-reasoning-across-turns).
- Every other gateway ignores them, and uses `content` and `tool_calls`.

If you keep the history yourself, copy the field to the assistant message:

```typescript
const response = unwrap(await broker.generateResponse(messages, tools));

messages.push({
  ...Message.assistant(response.content ?? '', response.toolCalls),
  nativeItems: response.nativeItems,
});
```

`generate` and `generateStream` return text only. Their last parameter, `onAssistantMessage`, receives the final assistant message with its native items.

Native items take the place of `content` and `tool_calls` in the request. **If you edit an assistant message, remove its `nativeItems`.** Otherwise the API receives the original text.

Reasoning is tied to everything before it. If you remove or change an earlier message, or change the system prompt, the API discards the reasoning that follows. It also discards reasoning from another model. The answer is still successful. When the API reports the loss, the response metadata has the reasons under `input_transformations`, and the gateway logs a warning.

A `reasoning` item that has no `encrypted_content` fails before the request with a `ValidationError` whose `field` is `nativeItems`.

The items are private. `console.log`, traces and errors show none of their content. `JSON.stringify` keeps them, so that you can store a conversation. Protect what you store. The opt-in `onWire` recovery hook receives complete requests and responses, so it receives the items too.

## Finish reasons

The Responses API has no finish reason. The gateway derives one:

| Response | `finishReason` |
| -------- | -------------- |
| completed | `'stop'` |
| completed, with a function call | `'tool_calls'` |
| completed, with a refusal | `'refusal'`. The text is in `metadata.refusal` |
| incomplete, output limit reached | `'length'` |
| incomplete, any other reason | that reason |

Tool calls are present only with `'tool_calls'`, so a truncated call never runs.

For a refusal or an incomplete response, `generate` and `generateObject` return a `StreamEventError` with the reason `incomplete_completion`. Both streaming methods yield it after the content. Its `evidence` has the finish reason, the usage and the metadata. With `recovery`, `generateObject` and truncated responses give a `RecoveryError`. Read the evidence with `inspectRecoveryFailure`.

`content` is `null` when a response has no message. `usage` has the token counts. `metadata.usage` is the provider's own object, with its count of reasoning tokens. `metadata` also has the response's `id` and `status` and, for an incomplete response, `incomplete_details`.

## Errors

- A response that failed is a `StreamEventError` with the reason `provider_error`. The message has OpenAI's error code.
- An HTTP error status is a `GatewayError` with the `statusCode`. Read `body` for the provider's reason. The body is not in the message, and `console.log` does not show it, because it can repeat private input.
- In `generateStreamEvents`, an HTTP error is a `provider_error`, and `detail` has `{ status, body }`.

## Example

`examples/openai_responses_tools.ts` runs a tool call in two rounds, with an ordinary call and with a stream. It uses tokens on your account.

```bash
npm run example:openai-responses -- gpt-6.2-sol
```
