import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isErr, unwrap } from '../../error';
import { createNativeItems, OPENAI_RESPONSES_ITEMS } from '../native-items';
import { type CompletionConfig, type LlmMessage, Message, type ReasoningEffort } from '../models';
import {
  decodeResponse,
  observeResponseBody,
  responsesRequestError,
  toResponsesRequest,
} from './openai-responses-protocol';

function fixture(name: string): Record<string, unknown> {
  const path = join(__dirname, '__fixtures__/openai_responses', name);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Test fixture names only
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

const user = [Message.user('hi')];
const request = (config?: CompletionConfig): Record<string, unknown> =>
  toResponsesRequest('gpt-6.2-sol', user, config);
const MINIMAL = {
  model: 'gpt-6.2-sol',
  input: [{ role: 'user', content: 'hi' }],
  store: false,
};

describe('a Responses request', () => {
  it('has only the model, the input and store when no control is set', () => {
    expect(request()).toEqual(MINIMAL);
  });

  it.each<[string, CompletionConfig, Record<string, unknown>]>([
    ['the output limit', { maxTokens: 17 }, { max_output_tokens: 17 }],
    ['a zero temperature', { temperature: 0 }, { temperature: 0 }],
    ['top_p', { topP: 0.5 }, { top_p: 0.5 }],
    ['the frequency penalty', { frequencyPenalty: 0.4 }, { frequency_penalty: 0.4 }],
    ['the presence penalty', { presencePenalty: 0.3 }, { presence_penalty: 0.3 }],
    ['text output', { responseFormat: { type: 'text' } }, { text: { format: { type: 'text' } } }],
    [
      'JSON output without a schema',
      { responseFormat: { type: 'json_object' } },
      { text: { format: { type: 'json_object' } } },
    ],
    [
      'JSON output with a schema',
      { responseFormat: { type: 'json_object', schema: { type: 'object' } } },
      {
        text: {
          format: {
            type: 'json_schema',
            name: 'response',
            schema: { type: 'object' },
            strict: false,
          },
        },
      },
    ],
    ['no context size', { numCtx: 4096, topK: 3 }, {}],
  ])('sends %s', (_name, config, expected) => {
    expect(request(config)).toEqual({ ...MINIMAL, ...expected });
  });

  it.each<[ReasoningEffort, string]>([
    ['disabled', 'none'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
  ])('sends the effort %s as %s', (reasoningEffort, effort) => {
    expect(request({ reasoningEffort })).toEqual({ ...MINIMAL, reasoning: { effort } });
  });

  it('is the same for an unregistered model', () => {
    const config = { maxTokens: 17, temperature: 0.2, reasoningEffort: 'high' } as const;
    const tool = {
      type: 'function',
      function: { name: 'look', description: 'Looks', parameters: { type: 'object' } },
    } as const;

    const known = toResponsesRequest('o1', user, config, [tool]);

    expect(toResponsesRequest('not-a-model', user, config, [tool])).toEqual({
      ...known,
      model: 'not-a-model',
    });
  });

  it.each([
    [undefined, false],
    [true, true],
    [false, false],
  ])('sends a tool whose strict value is %s with strict %s', (strict, expected) => {
    const descriptor = { name: 'look', description: 'Looks', parameters: { type: 'object' } };

    expect(
      toResponsesRequest('m', user, {}, [
        { type: 'function', function: { ...descriptor, ...(strict !== undefined && { strict }) } },
      ]).tools
    ).toEqual([{ type: 'function', ...descriptor, strict: expected }]);
  });

  it('matches the captured structured request', () => {
    const captured = fixture('structured.request.json');
    const { text } = captured as { text: { format: { schema: Record<string, unknown> } } };

    expect(
      toResponsesRequest('gpt-6.2-sol', [], {
        maxTokens: 2000,
        responseFormat: { type: 'json_object', schema: text.format.schema },
      })
    ).toEqual({ ...captured, input: [] });
  });

  it('matches the captured image request', () => {
    const captured = fixture('image.request.json') as {
      input: [{ content: [{ text: string }, { image_url: string }] }];
    };
    const [text, image] = captured.input[0].content;

    const body = toResponsesRequest(
      'gpt-6.2-sol',
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: text.text },
            { type: 'image_url', image_url: { url: image.image_url } },
          ],
        } as LlmMessage,
      ],
      { maxTokens: 2000 }
    );

    expect(body).toEqual(captured);
  });
});

describe('Responses input items', () => {
  const call = {
    id: 'call_1',
    type: 'function' as const,
    function: { name: 'look', arguments: '{"at":1}' },
  };
  const callItem = {
    type: 'function_call',
    call_id: 'call_1',
    name: 'look',
    arguments: '{"at":1}',
  };
  const input = (...messages: LlmMessage[]): unknown => toResponsesRequest('m', messages).input;

  it('adapts each role', () => {
    expect(
      input(
        Message.system('rules'),
        Message.user('question'),
        Message.assistant('Looking', [call]),
        Message.tool('"found"', 'call_1', 'look'),
        Message.assistant('Done')
      )
    ).toEqual([
      { role: 'system', content: 'rules' },
      { role: 'user', content: 'question' },
      { role: 'assistant', content: 'Looking' },
      callItem,
      { type: 'function_call_output', call_id: 'call_1', output: '"found"' },
      { role: 'assistant', content: 'Done' },
    ]);
  });

  it('sends only the call for an assistant message without text', () => {
    expect(input(Message.assistant('', [call]))).toEqual([callItem]);
  });

  const items = [
    { type: 'reasoning', id: 'rs_1', encrypted_content: 'sealed', summary: [], added_later: 1 },
    { type: 'unknown_item', anything: { nested: [null] } },
  ];

  it('sends native items, unknown types included, in place of the text and calls', () => {
    const nativeItems = createNativeItems(OPENAI_RESPONSES_ITEMS, 'another-model', items);

    expect(input({ ...Message.assistant('text', [call]), nativeItems })).toEqual(items);
  });

  it("ignores another API's native items", () => {
    const nativeItems = createNativeItems('another_api', 'm', items);

    expect(input({ ...Message.assistant('text'), nativeItems })).toEqual([
      { role: 'assistant', content: 'text' },
    ]);
  });

  it.each([
    ['missing', {}],
    ['null', { encrypted_content: null }],
    ['empty', { encrypted_content: '' }],
  ])('rejects a retained reasoning item with %s encrypted content', (_name, fields) => {
    const nativeItems = createNativeItems(OPENAI_RESPONSES_ITEMS, 'm', [
      { type: 'reasoning', id: 'private-id', ...fields },
    ]);

    const error = responsesRequestError([{ ...Message.assistant(''), nativeItems }]);

    expect(error?.field).toBe('nativeItems');
    expect(error?.message).not.toContain('private-id');
  });

  it('accepts a stored conversation after a JSON round trip', () => {
    const nativeItems = createNativeItems(OPENAI_RESPONSES_ITEMS, 'm', items);
    const stored = JSON.stringify({ ...Message.assistant('text'), nativeItems });

    expect(input(JSON.parse(stored) as LlmMessage)).toEqual(items);
  });
});

describe('controls that fail before dispatch', () => {
  it.each<[string, LlmMessage[], CompletionConfig]>([
    ['reasoningEffort', user, { reasoningEffort: 'enabled' }],
    ['thinking', [Message.assistant('text', undefined, 'thought')], {}],
  ])('rejects %s', (field, messages, config) => {
    expect(responsesRequestError(messages, config)?.field).toBe(field);
  });

  it('accepts retainReasoning', () => {
    expect(responsesRequestError(user, { retainReasoning: true })).toBeUndefined();
  });
});

/** Constructed from OpenAI's documentation: no refusal or failure was captured. */
const refusalPart = { type: 'refusal', refusal: 'I cannot help with that.' };
const text = (value: string): Record<string, unknown> => ({
  type: 'message',
  content: [{ type: 'output_text', text: value }],
});
const functionCall = {
  type: 'function_call',
  call_id: 'call_1',
  name: 'look',
  arguments: '{"at":1}',
};
const response = (fields: Record<string, unknown>): Record<string, unknown> => ({
  id: 'resp_1',
  status: 'completed',
  model: 'provider-model',
  output: [],
  error: null,
  incomplete_details: null,
  input_transformations: [],
  ...fields,
});

describe('a Responses response', () => {
  afterEach(() => jest.restoreAllMocks());

  it('maps a captured tool round', () => {
    const captured = fixture('tool_round_1.json');

    const result = unwrap(decodeResponse(captured, 'requested-model'));

    expect(result).toEqual({
      content: null,
      toolCalls: [
        {
          id: 'call_4c3828fa53454954ab4c1c23b7954516',
          type: 'function',
          function: { name: 'lookup_balance', arguments: '{"account":1153}' },
        },
      ],
      finishReason: 'tool_calls',
      model: 'gpt-6.2-sol',
      usage: {
        promptTokens: (captured.usage as Record<string, number>).input_tokens,
        completionTokens: (captured.usage as Record<string, number>).output_tokens,
        totalTokens: (captured.usage as Record<string, number>).total_tokens,
      },
      metadata: { id: captured.id, status: 'completed', usage: captured.usage },
      nativeItems: {
        api: 'openai_responses',
        model: 'requested-model',
        items: captured.output,
      },
    });
  });

  it('reports removed reasoning in metadata and a warning without its content', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const captured = fixture('reasoning_removed.json');

    const result = unwrap(decodeResponse(captured, 'm'));

    expect(result.finishReason).toBe('tool_calls');
    expect(result.metadata?.input_transformations).toEqual(captured.input_transformations);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).not.toContain('rs_');
  });

  it('reports a truncated response as length, with null content', () => {
    const result = unwrap(decodeResponse(fixture('truncated.json'), 'm'));

    expect(result).toMatchObject({
      content: null,
      finishReason: 'length',
      toolCalls: undefined,
      metadata: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
    });
  });

  it('returns no call from an incomplete response', () => {
    const result = unwrap(
      decodeResponse(
        response({
          status: 'incomplete',
          incomplete_details: { reason: 'content_filter' },
          output: [{ ...functionCall, arguments: '{"at":' }],
        }),
        'm'
      )
    );

    expect(result.finishReason).toBe('content_filter');
    expect(result.toolCalls).toBeUndefined();
  });

  it('gives a constructed refusal priority over a function call', () => {
    const output = [{ type: 'message', content: [refusalPart] }, functionCall];

    const result = unwrap(decodeResponse(response({ output }), 'm'));

    expect(result.finishReason).toBe('refusal');
    expect(result.toolCalls).toBeUndefined();
    expect(result.content).toBe('');
    expect(result.metadata?.refusal).toBe('I cannot help with that.');
  });

  it('joins every message, or returns the last one for structured output', () => {
    const body = response({ output: [text('Thinking. '), text('{"a":1}')] });

    expect(unwrap(decodeResponse(body, 'm')).content).toBe('Thinking. {"a":1}');
    expect(unwrap(decodeResponse(body, 'm', true)).content).toBe('{"a":1}');
  });

  it('names a constructed failure by its code only', () => {
    const error = { code: 'server_error', message: 'private text' };

    const result = decodeResponse(response({ status: 'failed', error }), 'm');

    expect(result).toEqual({
      ok: false,
      error: {
        reason: 'provider_error',
        message: 'OpenAI reported a failure: server_error',
        detail: error,
      },
    });
  });

  it.each([
    ['an unknown status', response({ status: 'in_progress' })],
    ['incomplete without a reason', response({ status: 'incomplete' })],
    ['no output', { status: 'completed' }],
    ['arguments that are not JSON', response({ output: [{ ...functionCall, arguments: '{' }] })],
    ['arguments that are a list', response({ output: [{ ...functionCall, arguments: '[]' }] })],
    ['a call without an ID', response({ output: [{ ...functionCall, call_id: undefined }] })],
    ['no JSON at all', undefined],
  ])('rejects %s', (_name, body) => {
    const result = decodeResponse(body, 'm');

    expect(isErr(result) && result.error.reason).toBe('invalid_stream_event');
  });
});

it('counts the output in a complete body only', () => {
  const body = new TextEncoder().encode(
    JSON.stringify(response({ output: [text('é'), functionCall] }))
  );

  expect(observeResponseBody(body)).toMatchObject({ contentBytes: 2, completedToolCalls: 1 });
  expect(observeResponseBody(body.slice(0, -1))).toMatchObject({
    contentBytes: 0,
    completedToolCalls: 0,
  });
});
