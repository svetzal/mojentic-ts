/**
 * OpenAI Responses API wire format, without I/O: request bodies from messages and configuration,
 * and gateway responses from response objects.
 */

import { z } from 'zod';
import { Err, Ok, type Result, ValidationError } from '../../error';
import { createNativeItems, OPENAI_RESPONSES_ITEMS } from '../native-items';
import type {
  CompletionConfig,
  CompletionUsage,
  ContentItem,
  FinishReason,
  GatewayResponse,
  LlmMessage,
  ToolCall,
} from '../models';
import type { SemanticProgress } from '../recovery';
import type { ToolDescriptor } from '../tools';
import { getTextFromContent, isImageItem, resolveImageUrl } from './openai-messages-adapter';
import { openAIReasoningError, toOpenAIEffort } from './openai-reasoning';
import { parseJson } from './stream-event-transport';

/** Why a response object is not a usable completion. `detail` can repeat private content. */
export interface ResponseFault {
  readonly reason: 'provider_error' | 'invalid_stream_event';
  readonly message: string;
  readonly detail: unknown;
}

const reasoningItem = z.object({ type: z.literal('reasoning') });
const sealedReasoning = z.object({ encrypted_content: z.string().min(1) });

/**
 * The first control or message that must fail before a request is sent.
 *
 * The API ignores a reasoning item without its encrypted content and does not report the loss.
 */
export function responsesRequestError(
  messages: readonly LlmMessage[],
  config?: CompletionConfig
): ValidationError | undefined {
  const unsealed = messages
    .flatMap((message) => nativeInput(message) ?? [])
    .some(
      (item) => reasoningItem.safeParse(item).success && !sealedReasoning.safeParse(item).success
    );
  if (unsealed) {
    return new ValidationError(
      'A retained reasoning item has no encrypted_content, so OpenAI would ignore it',
      'nativeItems'
    );
  }
  return openAIReasoningError(messages, config);
}

/** The items to send for a message that came from this API, or undefined. */
function nativeInput(message: LlmMessage): readonly unknown[] | undefined {
  return message.role === 'assistant' && message.nativeItems?.api === OPENAI_RESPONSES_ITEMS
    ? message.nativeItems.items
    : undefined;
}

/**
 * Build a request. It sends each control that the caller set, for every model, and lets the
 * provider reject what the model does not support. It never reads the model registry.
 */
export function toResponsesRequest(
  model: string,
  messages: readonly LlmMessage[],
  config: CompletionConfig = {},
  tools: readonly ToolDescriptor[] = []
): Record<string, unknown> {
  const { reasoningEffort: effort } = config;
  const format = textFormat(config.responseFormat);
  const controls = {
    max_output_tokens: config.maxTokens,
    temperature: config.temperature,
    top_p: config.topP,
    frequency_penalty: config.frequencyPenalty,
    presence_penalty: config.presencePenalty,
    reasoning: effort && { effort: toOpenAIEffort(effort) },
    text: format && { format },
    tools: tools.length > 0 ? tools.map(toResponsesTool) : undefined,
  };
  return {
    model,
    input: messages.flatMap(toInputItems),
    store: false,
    ...Object.fromEntries(Object.entries(controls).filter(([, value]) => value !== undefined)),
  };
}

/** Without `strict`, the API treats the schema as strict and rejects ordinary ones. */
function textFormat(
  format: CompletionConfig['responseFormat']
): Record<string, unknown> | undefined {
  if (format === undefined) return undefined;
  if (format.type === 'text') return { type: 'text' };
  if (format.schema === undefined) return { type: 'json_object' };
  return { type: 'json_schema', name: 'response', schema: format.schema, strict: false };
}

/** Without `strict`, the API changes the schema: it makes optional parameters required. */
function toResponsesTool({ function: descriptor }: ToolDescriptor): Record<string, unknown> {
  const { name, description, parameters, strict = false } = descriptor;
  return { type: 'function', name, description, parameters, strict };
}

function toInputItems(message: LlmMessage): readonly unknown[] {
  switch (message.role) {
    case 'assistant':
      return nativeInput(message) ?? toAssistantItems(message);
    case 'tool':
      return [
        {
          type: 'function_call_output',
          call_id: message.tool_call_id,
          output: getTextFromContent(message),
        },
      ];
    default:
      return [{ role: message.role, content: toInputContent(message) }];
  }
}

function toInputContent(message: LlmMessage): unknown {
  return Array.isArray(message.content) && message.content.some(isImageItem)
    ? message.content.flatMap(toContentPart)
    : getTextFromContent(message);
}

function toContentPart(item: ContentItem): readonly unknown[] {
  if (item.type === 'text') return item.text ? [{ type: 'input_text', text: item.text }] : [];
  const url = item.image_url?.url ? resolveImageUrl(item.image_url.url) : null;
  return url === null ? [] : [{ type: 'input_image', image_url: url }];
}

function toAssistantItems(message: LlmMessage): readonly unknown[] {
  const content = getTextFromContent(message);
  const calls = (message.tool_calls ?? []).map((call) => ({
    type: 'function_call',
    call_id: call.id,
    name: call.function.name,
    arguments: call.function.arguments,
  }));
  return content === '' ? calls : [{ role: 'assistant', content }, ...calls];
}

const responseSchema = z.looseObject({
  status: z.string(),
  model: z.string().optional(),
  output: z.array(z.unknown()),
  incomplete_details: z.looseObject({ reason: z.string().optional() }).nullish(),
  input_transformations: z.array(z.unknown()).nullish(),
});
type ResponseObject = z.infer<typeof responseSchema>;

const failedSchema = z.object({ status: z.literal('failed'), error: z.unknown() });
const errorCodeSchema = z.object({ code: z.string() });
const messageSchema = z.object({ type: z.literal('message'), content: z.array(z.unknown()) });
const textPartSchema = z.object({ type: z.literal('output_text'), text: z.string() });
const refusalPartSchema = z.object({ type: z.literal('refusal'), refusal: z.string() });
const callItemSchema = z.object({ type: z.literal('function_call') });
const callSchema = callItemSchema.extend({
  call_id: z.string(),
  name: z.string(),
  arguments: z.string(),
});
const usageSchema = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  total_tokens: z.number(),
});

/** Every value that has the schema's shape. */
function matching<T>(values: readonly unknown[], schema: z.ZodType<T>): T[] {
  return values.flatMap((value) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
}

/** A provider error, named by its code only, because its message can repeat the request. */
export function providerFault(error: unknown): ResponseFault {
  const code = errorCodeSchema.safeParse(error).data?.code ?? 'no code reported';
  return { reason: 'provider_error', message: `OpenAI reported a failure: ${code}`, detail: error };
}

function invalid(message: string, detail: unknown): Result<never, ResponseFault> {
  return Err({ reason: 'invalid_stream_event', message, detail });
}

/**
 * Convert a response object.
 *
 * Tool calls are returned only with the finish reason `tool_calls`, so a caller cannot run one
 * from an unfinished response. `lastMessageOnly` is for structured output, where an earlier
 * message is commentary and not part of the object.
 */
export function decodeResponse(
  json: unknown,
  requestedModel: string,
  lastMessageOnly = false
): Result<GatewayResponse, ResponseFault> {
  const failed = failedSchema.safeParse(json);
  if (failed.success) return Err(providerFault(failed.data.error));

  const parsed = responseSchema.safeParse(json);
  if (!parsed.success) return invalid('OpenAI returned an invalid response', json);
  const response = parsed.data;

  const finishReason = finishReasonOf(response);
  if (finishReason === undefined) {
    return invalid('OpenAI returned a response without a usable status', json);
  }
  const toolCalls = finishReason === 'tool_calls' ? toolCallsOf(response.output) : undefined;
  if (finishReason === 'tool_calls' && toolCalls === undefined) {
    return invalid('OpenAI returned an invalid function call', json);
  }

  warnOfRemovedReasoning(response.input_transformations ?? []);
  return Ok({
    content: contentOf(response.output, lastMessageOnly),
    toolCalls,
    finishReason,
    model: response.model,
    usage: usageOf(response.usage),
    metadata: metadataOf(response),
    nativeItems: createNativeItems(OPENAI_RESPONSES_ITEMS, requestedModel, response.output),
  });
}

/** The API reports a status, not a finish reason. A refusal has priority over a function call. */
function finishReasonOf(response: ResponseObject): FinishReason | undefined {
  if (response.status === 'incomplete') {
    const reason = response.incomplete_details?.reason;
    return reason === 'max_output_tokens' ? 'length' : reason;
  }
  if (response.status !== 'completed') return undefined;
  if (refusalsOf(response.output).length > 0) return 'refusal';
  return matching(response.output, callItemSchema).length > 0 ? 'tool_calls' : 'stop';
}

/** Every function call, or undefined when one of them is not complete and valid. */
function toolCallsOf(output: readonly unknown[]): ToolCall[] | undefined {
  const calls = matching(output, callSchema).filter(({ arguments: json }) => {
    const value = parseJson(json)?.value;
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  });
  if (calls.length !== matching(output, callItemSchema).length) return undefined;
  return calls.map(({ call_id, name, arguments: json }) => ({
    id: call_id,
    type: 'function',
    function: { name, arguments: json },
  }));
}

function contentOf(output: readonly unknown[], lastMessageOnly: boolean): string | null {
  const messages = matching(output, messageSchema).slice(lastMessageOnly ? -1 : 0);
  if (messages.length === 0) return null;
  return messages
    .flatMap((message) => matching(message.content, textPartSchema))
    .map((part) => part.text)
    .join('');
}

function refusalsOf(output: readonly unknown[]): string[] {
  return matching(output, messageSchema)
    .flatMap((message) => matching(message.content, refusalPartSchema))
    .map((part) => part.refusal);
}

function usageOf(reported: unknown): CompletionUsage | undefined {
  const usage = usageSchema.safeParse(reported);
  return usage.success
    ? {
        promptTokens: usage.data.input_tokens,
        completionTokens: usage.data.output_tokens,
        totalTokens: usage.data.total_tokens,
      }
    : undefined;
}

/** The reported fields that have no slot of their own. Null and empty values are left out. */
function metadataOf(response: ResponseObject): Record<string, unknown> {
  const { id, status, incomplete_details, input_transformations, usage, output } = response;
  const refusal = refusalsOf(output).join('');
  return Object.fromEntries(
    Object.entries({
      id,
      status,
      incomplete_details,
      input_transformations,
      usage,
      refusal,
    }).filter(
      ([, value]) =>
        value !== undefined &&
        value !== null &&
        value !== '' &&
        !(Array.isArray(value) && value.length === 0)
    )
  );
}

function warnOfRemovedReasoning(removed: readonly unknown[]): void {
  if (removed.length === 0) return;
  console.warn(
    `OpenAI did not use ${removed.length} reasoning item(s) from this request. ` +
      'The response metadata gives the reasons under input_transformations.'
  );
}

/** Count the output in a received response body, for recovery progress. */
export function observeResponseBody(bytes: Uint8Array): SemanticProgress {
  const response = responseSchema.safeParse(parseJson(new TextDecoder().decode(bytes))?.value);
  const output = response.success ? response.data.output : [];
  return Object.freeze({
    contentBytes: Buffer.byteLength(contentOf(output, false) ?? ''),
    reasoningBytes: 0,
    toolFragments: 0,
    completedToolCalls: matching(output, callSchema).length,
  });
}
