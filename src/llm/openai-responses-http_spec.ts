/** The default OpenAI API through the public broker and session, over the in-process transport. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { createEndpoint, type Endpoint } from '../../scripts/test-support/transport.cjs';
import { MonotonicClockGateway } from './monotonic-clock-gateway';
import {
  ChatSession,
  type CompletionConfig,
  GatewayError,
  type GatewayResponse,
  inspectRecoveryFailure,
  isErr,
  isOk,
  LLMCallTracerEvent,
  LlmBroker,
  type LlmMessage,
  LLMResponseTracerEvent,
  type LlmStreamEvent,
  type LlmTool,
  Message,
  OllamaGateway,
  Ok,
  OMLXGateway,
  OpenAIGateway,
  RecoveryError,
  type RecoveryOptions,
  type Result,
  type StreamChunk,
  StreamEventError,
  type ToolDescriptor,
  TracerSystem,
  unwrap,
  ValidationError,
} from '../index';

interface ApiResponse extends Record<string, unknown> {
  readonly output: readonly Record<string, unknown>[];
}
interface ApiRequest extends Record<string, unknown> {
  readonly input: readonly Record<string, unknown>[];
}

const FIXTURES = join(__dirname, 'gateways/__fixtures__/openai_responses');
// eslint-disable-next-line security/detect-non-literal-fs-filename -- Test fixture names only
const read = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');
const requestFixture = (name: string): ApiRequest =>
  JSON.parse(read(`${name}.request.json`)) as ApiRequest;
const responseFixture = (name: string): ApiResponse =>
  JSON.parse(read(`${name}.json`)) as ApiResponse;

const MODEL = 'gpt-6.2-sol';
const ROUNDS = ['tool_round_1', 'tool_round_2', 'tool_round_3'] as const;
const QUESTION = String(requestFixture('tool_round_1').input[0].content);
const ANSWER = unwrapText(responseFixture('tool_round_3'));

function unwrapText(response: ApiResponse): string {
  const parts = response.output.flatMap((item) => (item.content ?? []) as { text?: string }[]);
  return parts.map((part) => part.text ?? '').join('');
}

type Reply = { readonly status?: number; readonly body: string; readonly cut?: boolean };
const json = (body: unknown, status = 200): Reply => ({ body: JSON.stringify(body), status });
const event = (type: string, fields: object = {}): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const delta = (text: string): string => event('response.output_text.delta', { delta: text });
const completed = (response: object): string => event('response.completed', { response });
const stream = (...frames: string[]): Reply => ({ body: frames.join('') });

/** The stream that carries a captured response, in the event order of `stream_tool_call.sse`. */
function streamed(response: ApiResponse): Reply {
  const frames = response.output.flatMap((item, output_index) => [
    item.type === 'function_call'
      ? event('response.function_call_arguments.delta', { output_index, delta: item.arguments })
      : '',
    event('response.output_item.done', { output_index, item }),
  ]);
  const text = unwrapText(response);
  return stream(...frames, text === '' ? '' : delta(text), completed(response));
}

const message = (text: string): Record<string, unknown> => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text }],
});
const apiResponse = (output: readonly Record<string, unknown>[], fields = {}): ApiResponse => ({
  id: 'resp_1',
  status: 'completed',
  model: MODEL,
  error: null,
  incomplete_details: null,
  input_transformations: [],
  usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
  ...fields,
  output,
});
/** Constructed from OpenAI's documentation: no refusal or failure was captured. */
const REFUSAL = apiResponse([
  { type: 'message', content: [{ type: 'refusal', refusal: 'I cannot help.' }] },
]);
const FAILED = apiResponse([], {
  status: 'failed',
  error: { code: 'server_error', message: 'SENTINEL-provider-text' },
});
const CALL = {
  type: 'function_call',
  id: 'fc_1',
  call_id: 'call_1',
  name: 'lookup_balance',
  arguments: '{"account":1153}',
};
const CUT_OFF_CALL = apiResponse([CALL], {
  status: 'incomplete',
  incomplete_details: { reason: 'max_output_tokens' },
});

const recovery: RecoveryOptions = {
  maxAttempts: 2,
  baseDelayMs: 0,
  jitter: () => 0,
  admit: async () => 'allow',
};

describe('OpenAI Responses over HTTP', () => {
  let endpoint: Endpoint;
  let url: string;
  let replies: Reply[];
  let sent: { path: string; text: string; body: ApiRequest }[];
  let accounts: number[];
  let lookupBalance: LlmTool;

  beforeEach(async () => {
    replies = [];
    sent = [];
    accounts = [];
    const balances = new Map([
      [1153, 48211],
      [857, 90017],
    ]);
    const tool = requestFixture('tool_round_1').tools as [
      ToolDescriptor['function'] & { type: string },
    ];
    const { name, description, parameters } = tool[0];
    lookupBalance = {
      name: () => name,
      matches: (other: string) => other === name,
      descriptor: () => ({ type: 'function', function: { name, description, parameters } }),
      run: async (args: Record<string, unknown>) => {
        accounts.push(Number(args.account));
        return Ok(balances.get(Number(args.account)) ?? 0);
      },
    } as unknown as LlmTool;
    endpoint = createEndpoint(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const text = Buffer.concat(chunks).toString();
      sent.push({ path: request.url, text, body: JSON.parse(text) as ApiRequest });
      const reply = replies.shift();
      if (!reply) throw new Error('No reply is configured');
      response.writeHead(reply.status ?? 200, {});
      if (!reply.cut) {
        response.end(reply.body);
        return;
      }
      response.write(reply.body);
      response.destroy();
    });
    await new Promise<void>((resolve) => endpoint.activate(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${endpoint.address().port}/v1`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await new Promise<void>((resolve) => endpoint.close(resolve));
  });

  const gateway = (): OpenAIGateway => new OpenAIGateway('key', url);
  const broker = (tracer?: TracerSystem): LlmBroker => new LlmBroker(MODEL, gateway(), tracer);
  const hi = (): LlmMessage[] => [Message.user('hi')];
  async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
    const collected: T[] = [];
    for await (const item of items) collected.push(item);
    return collected;
  }
  const chunks = (config?: CompletionConfig): Promise<Result<StreamChunk, Error>[]> =>
    collect(gateway().generateStream(MODEL, hi(), config));
  const events = (config?: CompletionConfig): Promise<LlmStreamEvent[]> =>
    collect(gateway().generateStreamEvents(MODEL, hi(), config));
  function errorOf<E extends Error>(
    result: Result<unknown, Error> | undefined,
    type: abstract new (...args: never[]) => E
  ): E {
    if (!result || !isErr(result) || !(result.error instanceof type))
      throw new Error(`Expected a ${type.name}: ${inspect(result)}`);
    return result.error;
  }
  const streamError = (result: Result<unknown, Error> | undefined): StreamEventError =>
    errorOf(result, StreamEventError);
  function terminalError(all: readonly LlmStreamEvent[]): StreamEventError {
    const last = all.at(-1);
    if (last?.type !== 'error') throw new Error(`Expected an error event: ${inspect(last)}`);
    return last.error;
  }

  describe('API selection', () => {
    const chatReply = json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });

    it('uses Responses by default', async () => {
      replies.push(json(apiResponse([message('ok')])));

      const result = await gateway().generate(MODEL, hi());

      expect(unwrap(result).content).toBe('ok');
      expect(sent.map(({ path }) => path)).toEqual(['/v1/responses']);
      expect(gateway().completionApi).toBe('responses');
    });

    it('uses Chat Completions only when selected', async () => {
      replies.push(chatReply);
      const legacy = new OpenAIGateway('key', url, { api: 'chat_completions' });

      await legacy.generate('gpt-4o', hi(), { maxTokens: 17 });

      expect(sent.map(({ path, text }) => [path, text])).toEqual([
        [
          '/v1/chat/completions',
          '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}],"max_tokens":17}',
        ],
      ]);
      expect(legacy.recoveryCapabilities.evidence.clientAbort.endpoint).toBe(
        '/v1/chat/completions'
      );
    });

    it('rejects an unknown API when the gateway is created', () => {
      const create = (): OpenAIGateway => new OpenAIGateway('key', url, { api: 'chat' as never });

      expect(create).toThrow(ValidationError);
      expect(create).toThrow("Unknown OpenAI API: chat. Use 'responses' or 'chat_completions'.");
    });

    it('never sends a rejected request again to the other API', async () => {
      replies.push(json({ error: { message: 'no such route' } }, 404));

      const result = await gateway().generate('gpt-3.5-turbo', hi());

      expect(isErr(result) && result.error).toMatchObject({ statusCode: 404 });
      expect(sent.map(({ path }) => path)).toEqual(['/v1/responses']);
    });
  });

  describe('a tool loop', () => {
    const CONFIG: CompletionConfig = { maxTokens: 6000, reasoningEffort: 'high' };

    async function ordinary(config = CONFIG): Promise<string> {
      replies.push(...ROUNDS.map((round) => json(responseFixture(round))));
      return unwrap(await broker().generate([Message.user(QUESTION)], [lookupBalance], config));
    }
    async function streaming(config = CONFIG): Promise<string> {
      replies.push(...ROUNDS.map((round) => streamed(responseFixture(round))));
      const results = await collect(
        broker().generateStream([Message.user(QUESTION)], config, [lookupBalance])
      );
      return results.map(unwrap).join('');
    }

    it('sends the captured requests', async () => {
      expect(await ordinary()).toBe(ANSWER);

      expect(accounts).toEqual([1153, 857]);
      // The capture also asked for a reasoning summary, which the gateway does not support.
      expect(sent.map(({ body }) => body)).toEqual(
        ROUNDS.map((round) => ({ ...requestFixture(round), reasoning: { effort: 'high' } }))
      );
    });

    it.each([
      ['ordinary', () => ordinary({ ...CONFIG, recovery })],
      ['streaming', () => streaming()],
      ['streaming with recovery', () => streaming({ ...CONFIG, recovery })],
    ])('sends the same input from %s calls', async (_name, run) => {
      expect(await run()).toBe(ANSWER);

      expect(accounts).toEqual([1153, 857]);
      expect(sent.map(({ body }) => body.input)).toEqual(
        ROUNDS.map((round) => requestFixture(round).input)
      );
    });

    it.each<[string, (input: Record<string, unknown>[]) => Record<string, unknown>[]]>([
      ['removed', (input) => input.filter((item) => item.type !== 'reasoning')],
      ['moved', ([user, reasoning, ...rest]) => [user, ...rest, reasoning]],
      [
        'changed',
        (input) => input.map((item) => ({ ...item, encrypted_content: 'another value' })),
      ],
    ])('is compared strictly enough to find a %s native item', async (_name, damage) => {
      await ordinary();

      expect(sent[1].body.input).not.toEqual(damage([...requestFixture('tool_round_2').input]));
    });

    it('keeps native items after the API removed reasoning', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const removed = responseFixture('reasoning_removed');
      replies.push(json(removed), json(apiResponse([message('done')])));

      const result = await broker().generate(hi(), [lookupBalance]);

      expect(unwrap(result)).toBe('done');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(sent[1].body.input.slice(1, -1)).toEqual(removed.output);
    });

    it('runs no tool from an incomplete response', async () => {
      replies.push(
        json(CUT_OFF_CALL),
        stream(event('response.incomplete', { response: CUT_OFF_CALL }))
      );

      const result = await broker().generate(hi(), [lookupBalance]);
      const [chunk] = await collect(broker().generateStream(hi(), {}, [lookupBalance]));

      expect(streamError(result).evidence?.finishReason).toBe('length');
      expect(streamError(chunk).evidence?.finishReason).toBe('length');
      expect(accounts).toEqual([]);
    });

    it('keeps no call in the history when there is no tool to run', async () => {
      const messages = hi();
      replies.push(json(apiResponse([CALL])), streamed(apiResponse([CALL])));

      const result = await broker().generate(messages, undefined, { retainReasoning: true });
      const [chunk] = await collect(
        broker().generateStream(messages, { retainReasoning: true }, undefined)
      );

      expect(isErr(result) && result.error.name).toBe('ToolError');
      expect(isErr(chunk) && chunk.error.name).toBe('ToolError');
      expect(messages).toEqual(hi());
    });
  });

  describe('unfinished completions', () => {
    const schema = { type: 'object', properties: { city: { type: 'string' } } };

    it('returns a structured object', async () => {
      replies.push(json(responseFixture('structured')));

      expect(unwrap(await broker().generateObject(hi(), schema))).toEqual({
        city: 'Ottawa',
        note: 'Ottawa is in the province of Ontario.',
      });
    });

    it.each([
      ['refusal', REFUSAL],
      ['length', responseFixture('truncated')],
    ])('reports %s as an incomplete completion', async (finishReason, response) => {
      replies.push(json(response), json(response));

      const object = await broker().generateObject(hi(), schema);
      const text = await broker().generate(hi());

      for (const error of [streamError(object), streamError(text)]) {
        expect(error.reason).toBe('incomplete_completion');
        expect(error.message).toBe(`Completion ended with finish reason ${finishReason}`);
        expect(error.evidence?.finishReason).toBe(finishReason);
      }
    });

    it.each([
      ['refusal', REFUSAL],
      ['length', responseFixture('truncated')],
    ])(
      'reports structured %s through recovery without a resend',
      async (finishReason, response) => {
        replies.push(json(response));

        const result = await broker().generateObject(hi(), schema, { recovery });

        const error = errorOf(result, RecoveryError);
        const evidence = inspectRecoveryFailure(error.failure);
        expect(evidence?.responseEvidence?.finishReason).toBe(finishReason);
        expect(evidence?.cause).toMatchObject({ reason: 'incomplete_completion' });
        expect(sent).toHaveLength(1);
      }
    );

    it('reports a constructed failure as a provider error', async () => {
      replies.push(json(FAILED), json(FAILED));

      const result = await gateway().generate(MODEL, hi());
      const recovered = await gateway().generate(MODEL, hi(), { recovery: {} });

      expect(streamError(result).reason).toBe('provider_error');
      expect(streamError(result).message).toBe('OpenAI reported a failure: server_error');
      expect(isErr(recovered) && recovered.error).toMatchObject({
        failure: {
          provider: 'openai',
          category: 'provider_response',
          providerCode: 'server_error',
        },
      });
    });
  });

  describe('streams', () => {
    it('streams captured text in both APIs', async () => {
      replies.push({ body: read('stream_text.sse') }, { body: read('stream_text.sse') });

      const all = (await chunks()).map(unwrap);
      const streamEvents = await events();

      const text = all.map((chunk) => chunk.content ?? '').join('');
      expect(text).not.toBe('');
      expect(all.at(-1)).toMatchObject({
        done: true,
        finishReason: 'stop',
        nativeItems: { api: 'openai_responses', model: MODEL },
      });
      expect(streamEvents.map((each) => (each.type === 'content' ? each.text : '')).join('')).toBe(
        text
      );
      expect(streamEvents.at(-1)).toMatchObject({
        type: 'completed',
        metadata: { finishReason: 'stop', providerModel: MODEL },
      });
      expect(sent.map(({ body }) => body.stream)).toEqual([true, true]);
    });

    it('takes one tool call and complete native items from the terminal event', async () => {
      const body = read('stream_tool_call.sse');
      const [terminalLine] = body
        .split('\n')
        .filter((line) => /^data:.*completed"/.test(line))
        .slice(-1);
      const terminal = JSON.parse(terminalLine.slice(5)) as { response: ApiResponse };
      replies.push({ body });

      const all = (await chunks()).map(unwrap);

      expect(all).toHaveLength(1);
      expect(all[0].toolCalls).toHaveLength(1);
      expect(all[0].nativeItems?.items).toEqual(terminal.response.output);
      expect(JSON.stringify(all[0].nativeItems)).not.toContain('encrypted-placeholder-07');
    });

    it('rejects a tool call in the events API as soon as its item is done', async () => {
      const cutAfterItem = event('response.output_item.done', { item: CALL });
      replies.push(stream(cutAfterItem), stream(completed(apiResponse([CALL]))));

      expect(terminalError(await events()).reason).toBe('unexpected_tool_calls');
      expect(terminalError(await events()).reason).toBe('unexpected_tool_calls');
    });

    it('reports a truncated capture as length in both APIs, with usage as reported', async () => {
      replies.push({ body: read('stream_truncated.sse') }, { body: read('stream_truncated.sse') });

      for (const error of [streamError((await chunks())[0]), terminalError(await events())]) {
        expect(error.reason).toBe('incomplete_completion');
        expect(error.evidence).toMatchObject({ finishReason: 'length', usage: { totalTokens: 0 } });
      }
    });

    it.each<[string, string, string]>([
      ['no terminal event', delta('part'), 'incomplete_stream'],
      [
        'a terminal event without its line end',
        delta('part') + completed(apiResponse([message('part')])).trimEnd(),
        'incomplete_stream',
      ],
      ['a [DONE] marker', `${delta('part')}data: [DONE]\n\n`, 'invalid_stream_event'],
      ['a line that is not JSON', `${delta('part')}data: {"type\n\n`, 'invalid_stream_event'],
      [
        'a text delta without text',
        `${delta('part')}${event('response.output_text.delta')}`,
        'invalid_stream_event',
      ],
      [
        'a constructed error event',
        delta('part') + event('error', { code: 'server_error', message: 'private' }),
        'provider_error',
      ],
      [
        'a constructed failed event',
        delta('part') + event('response.failed', { response: FAILED }),
        'provider_error',
      ],
      ['a constructed refusal', delta('part') + completed(REFUSAL), 'incomplete_completion'],
    ])('ends %s with one error after the content', async (_name, body, reason) => {
      replies.push({ body }, { body });

      const results = await chunks();
      const streamEvents = await events();

      expect(results.slice(0, -1).map(unwrap)).toEqual([{ content: 'part', done: false }]);
      expect(streamError(results.at(-1)).reason).toBe(reason);
      expect(streamEvents.slice(0, -1)).toEqual([{ type: 'content', text: 'part' }]);
      expect(terminalError(streamEvents).reason).toBe(reason);
    });

    it('ignores unknown events and returns unknown output items unchanged', async () => {
      const unknown = { type: 'later_item', detail: { deep: [1, null] } };
      const call = apiResponse([unknown, CALL]);
      replies.push(
        stream(
          ': comment\n\n',
          event('response.later_event', { delta: 'not text' }),
          completed(call)
        ),
        streamed(apiResponse([message('done')]))
      );

      const results = await collect(broker().generateStream(hi(), {}, [lookupBalance]));

      expect(results.map(unwrap)).toEqual(['done']);
      expect(sent[1].body.input.slice(1, 3)).toEqual([unknown, CALL]);
    });

    it('reports the HTTP status and keeps the body for explicit reading', async () => {
      const body = read('error_reasoning_altered.json');
      replies.push({ status: 400, body }, { status: 400, body }, { status: 400, body });

      const ordinary = await gateway().generate(MODEL, hi());
      const [chunk] = await chunks();
      const eventError = terminalError(await events());

      for (const error of [errorOf(ordinary, GatewayError), errorOf(chunk, GatewayError)]) {
        expect(error.statusCode).toBe(400);
        expect(error.body).toBe(body);
        expect(inspect(error) + JSON.stringify(error)).not.toContain('rs_0881');
      }
      expect(eventError).toMatchObject({ reason: 'provider_error', detail: { status: 400, body } });
      expect(inspect(eventError) + JSON.stringify(eventError)).not.toContain('rs_0881');
    });

    it('reports a connection that failed', async () => {
      replies.push({ body: '', cut: true }, { body: delta('part'), cut: true });

      const result = await gateway().generate(MODEL, hi());
      const results = await chunks();

      expect(isErr(result) && result.error).toBeInstanceOf(GatewayError);
      expect(isErr(results[results.length - 1])).toBe(true);
    });
  });

  it.each<[string, string[], object]>([
    ['text', [delta(''), delta('hi')], { time_to_first_token_ms: 30, first_token_kind: 'content' }],
    [
      'arguments',
      [
        event('response.reasoning_summary_text.delta', { delta: 'thinking' }),
        event('response.function_call_arguments.delta', { delta: '{' }),
      ],
      { time_to_first_token_ms: 30, first_token_kind: 'tool_call' },
    ],
  ])('starts the first-token clock at the first non-empty %s', async (_name, frames, timing) => {
    let now = 0;
    jest.spyOn(MonotonicClockGateway.prototype, 'now').mockImplementation(() => now);
    const body = apiResponse([message('hi')]);
    const transport = jest.spyOn(globalThis, 'fetch').mockImplementation(() => {
      const bytes = [...frames, completed(body)].map((frame) => new TextEncoder().encode(frame));
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                now += 15;
                const next = bytes.shift();
                if (next) controller.enqueue(next);
                else controller.close();
              },
            },
            { highWaterMark: 0 }
          )
        )
      );
    });

    const all = await chunks();

    transport.mockRestore();
    expect(unwrap(all[all.length - 1]).evidence?.metadata).toMatchObject(timing);
  });

  describe('recovery', () => {
    const native = apiResponse([
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'SENTINEL-sealed', summary: [] },
      CALL,
    ]);

    it.each(['ordinary', 'streaming'])(
      'repeats an identical body with native items in an %s tool loop',
      async (mode) => {
        const unavailable = json({ error: { message: 'busy' } }, 503);
        const done = apiResponse([message('done')]);
        replies.push(
          ...(mode === 'ordinary'
            ? [json(native), unavailable, json(done)]
            : [streamed(native), unavailable, streamed(done)])
        );

        const text =
          mode === 'ordinary'
            ? unwrap(await broker().generate(hi(), [lookupBalance], { recovery }))
            : (await collect(broker().generateStream(hi(), { recovery }, [lookupBalance])))
                .map(unwrap)
                .join('');

        expect(text).toBe('done');
        expect(accounts).toEqual([1153]);
        expect(sent[2].text).toBe(sent[1].text);
        expect(sent[1].body.input.slice(1, 3)).toEqual(native.output);
      }
    );

    it('resends after raw progress but not after delivered text', async () => {
      const reasoning = event('response.output_item.done', { item: native.output[0] });
      replies.push(
        { body: reasoning },
        stream(delta('ok'), completed(apiResponse([message('ok')]))),
        { body: delta('part') }
      );

      const resent = await chunks({ recovery });
      const interrupted = await chunks({ recovery });

      expect(resent.map(unwrap).map((chunk) => chunk.content)).toEqual(['ok', undefined]);
      expect(sent).toHaveLength(3);
      expect(unwrap(interrupted[0]).content).toBe('part');
      const error = errorOf(interrupted[1], RecoveryError);
      expect(error.outcome).toBe('interrupted');
      expect(error.failure).toMatchObject({
        provider: 'openai',
        classification: { eligible: false, reason: 'semantic_output' },
        progress: { observed: { contentBytes: 4 }, delivered: { contentBytes: 4 } },
      });
    });

    it('exposes argument fragments and counts a completed call without running it', async () => {
      const call = event('response.output_item.done', { output_index: 1, item: CALL });
      const fragment = event('response.function_call_arguments.delta', {
        output_index: 1,
        delta: '{"account":1153}',
      });
      replies.push({ body: fragment + call });

      const results = await chunks({ recovery });

      expect(unwrap(results[0])).toMatchObject({
        done: false,
        toolCallFragments: [{ index: 1, function: { arguments: '{"account":1153}' } }],
      });
      const error = errorOf(results[1], RecoveryError);
      expect(error.failure.progress.observed).toMatchObject({
        toolFragments: 1,
        completedToolCalls: 1,
      });
      expect(sent).toHaveLength(1);
    });

    it.each<[string, string, string]>([
      ['refusal', completed(REFUSAL), 'refusal'],
      ['length', read('stream_truncated.sse'), 'length'],
    ])('reports a %s from either stream with its evidence', async (_name, body, finishReason) => {
      replies.push({ body }, { body });

      const [chunk] = await chunks({ recovery });
      const error = terminalError(await events({ recovery }));

      expect(isErr(chunk) && chunk.error).toMatchObject({ evidence: { finishReason } });
      expect(error.evidence?.finishReason).toBe(finishReason);
      expect(sent).toHaveLength(2);
    });

    it('completes an events stream, and drops a terminal event without its line end', async () => {
      const whole = delta('ok') + completed(apiResponse([message('ok')]));
      replies.push({ body: whole }, { body: whole.trimEnd() });

      expect((await events({ recovery })).map((each) => each.type)).toEqual([
        'content',
        'completed',
      ]);
      expect(terminalError(await events({ recovery })).reason).toBe('interrupted_stream');
    });

    it('cites Responses documentation in every capability', () => {
      const { evidence, ...values } = gateway().recoveryCapabilities;

      expect(values).toMatchObject({
        clientAbort: 'supported',
        requestCancellation: 'unsupported',
        requestStatus: 'unsupported',
        idempotency: 'unsupported',
        exactAttemptTermination: 'unknown',
      });
      for (const entry of Object.values(evidence))
        expect(entry).toMatchObject({ endpoint: '/v1/responses', inspectedOn: '2026-12-14' });
    });
  });

  describe('private evidence', () => {
    const sealed = 'SENTINEL-sealed';
    const private_ = apiResponse([
      { type: 'reasoning', id: 'rs_1', encrypted_content: sealed, summary: [] },
      CALL,
    ]);

    it('hides native items from default formatting, but keeps them in JSON', async () => {
      replies.push(json(private_));

      const response = unwrap<GatewayResponse, Error>(await gateway().generate(MODEL, hi()));

      expect(inspect(response, { depth: null })).not.toContain(sealed);
      expect(inspect(response, { depth: null })).toContain('items: 2 hidden');
      expect(JSON.stringify(response)).toContain(sealed);
    });

    it.each(['ordinary', 'streaming'])(
      'leaves native items out of %s traces, which name the API',
      async (mode) => {
        const tracer = new TracerSystem();
        const done = apiResponse([message('done')]);
        const call = broker(tracer);
        if (mode === 'ordinary') {
          replies.push(json(private_), json(done));
          await call.generate(hi(), [lookupBalance]);
        } else {
          replies.push(streamed(private_), streamed(done));
          await collect(call.generateStream(hi(), {}, [lookupBalance]));
        }

        const traced = tracer.getEvents();
        const llmEvents = traced.filter(
          (each): each is LLMCallTracerEvent | LLMResponseTracerEvent =>
            each instanceof LLMCallTracerEvent || each instanceof LLMResponseTracerEvent
        );
        expect(JSON.stringify(traced)).not.toContain(sealed);
        expect(llmEvents.map((each) => each.metadata?.api)).toEqual(Array(4).fill('responses'));
      }
    );

    it('names the legacy API in a trace', async () => {
      const tracer = new TracerSystem();
      replies.push(json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
      const legacy = new OpenAIGateway('key', url, { api: 'chat_completions' });

      await new LlmBroker('gpt-4o', legacy, tracer).generate(hi());

      expect(
        tracer.getEvents().map((each) => (each as LLMResponseTracerEvent).metadata?.api)
      ).toEqual(['chat_completions', 'chat_completions']);
    });

    it('omits native items from a recovery error, except through explicit inspection', async () => {
      const rejected = json({ error: { code: 'invalid_encrypted_content', message: sealed } }, 400);
      const wire: string[] = [];
      replies.push(json(private_), rejected);

      const result = await broker().generate(hi(), [lookupBalance], {
        recovery: {
          onWire: ({ direction, bytes }) => {
            if (direction === 'request') wire.push(Buffer.from(bytes).toString());
          },
        },
      });

      const error = errorOf(result, RecoveryError);
      expect(error.failure).toMatchObject({ httpStatus: 400, providerCode: undefined });
      expect(inspect(error, { depth: null }) + JSON.stringify(error)).not.toContain(sealed);
      expect(wire[1]).toContain(sealed);
      expect(Buffer.from(inspectRecoveryFailure(error.failure)?.bytes ?? []).toString()).toContain(
        sealed
      );
    });

    it('omits a malformed body from its error text', async () => {
      replies.push({ body: `{"output": ["${sealed}"` });

      const result = await gateway().generate(MODEL, hi());

      const error = streamError(result);
      expect(error.reason).toBe('invalid_stream_event');
      expect(inspect(error) + JSON.stringify(error)).not.toContain(sealed);
    });

    it('fails before dispatch in every API when retained reasoning is not sealed', async () => {
      const message_: LlmMessage = {
        ...Message.assistant('text'),
        nativeItems: { api: 'openai_responses', model: MODEL, items: [{ type: 'reasoning' }] },
      };

      const ordinary = await gateway().generate(MODEL, [message_]);
      const [chunk] = await collect(gateway().generateStream(MODEL, [message_]));
      const streamEvents = await collect(gateway().generateStreamEvents(MODEL, [message_]));

      expect(isErr(ordinary) && ordinary.error).toBeInstanceOf(ValidationError);
      expect(isErr(chunk) && chunk.error).toBeInstanceOf(ValidationError);
      expect(terminalError(streamEvents).detail).toBeInstanceOf(ValidationError);
      expect(sent).toEqual([]);
    });
  });

  describe('ChatSession', () => {
    const firstTurn = (): ApiResponse[] => ROUNDS.map(responseFixture);
    const next = apiResponse([message('later')]);
    type Mode = 'ordinary' | 'streaming';

    async function say(session: ChatSession, mode: Mode, text: string): Promise<string> {
      if (mode === 'ordinary') return session.send(text);
      return (await collect(session.sendStream(text))).join('');
    }
    function reply(mode: Mode, ...responses: ApiResponse[]): void {
      replies.push(...responses.map((each) => (mode === 'ordinary' ? json(each) : streamed(each))));
    }

    it.each<Mode>(['ordinary', 'streaming'])(
      'keeps the whole %s turn with retainReasoning',
      async (mode) => {
        const session = new ChatSession(broker(), {
          tools: [lookupBalance],
          retainReasoning: true,
        });
        reply(mode, ...firstTurn(), next);

        expect(await say(session, mode, QUESTION)).toBe(ANSWER);
        expect(await say(session, mode, 'And then?')).toBe('later');

        const [, ...lastInput] = sent[3].body.input;
        expect(lastInput).toEqual([
          ...requestFixture('tool_round_3').input,
          ...responseFixture('tool_round_3').output,
          { role: 'user', content: 'And then?' },
        ]);
      }
    );

    it.each<Mode>(['ordinary', 'streaming'])(
      'keeps only the text of a %s turn by default',
      async (mode) => {
        const session = new ChatSession(broker(), { tools: [lookupBalance] });
        reply(mode, ...firstTurn(), next);

        await say(session, mode, QUESTION);
        await say(session, mode, 'And then?');

        expect(sent[1].body.input.slice(1)).toEqual(requestFixture('tool_round_2').input);
        expect(sent[3].body.input.slice(1)).toEqual([
          { role: 'user', content: QUESTION },
          { role: 'assistant', content: ANSWER },
          { role: 'user', content: 'And then?' },
        ]);
        expect(sent[3].body).not.toHaveProperty('temperature');
      }
    );

    it('drops native items from the tool messages that recovery keeps', async () => {
      const session = new ChatSession(broker(), { tools: [lookupBalance] });
      reply('ordinary', ...firstTurn());
      await session.send(QUESTION, recovery);
      reply('streaming', ...firstTurn());
      await collect(session.sendStream(QUESTION, recovery));

      const kept = session.getMessages();

      expect(kept.filter((each) => each.role === 'tool')).toHaveLength(4);
      expect(kept.filter((each) => each.nativeItems !== undefined)).toEqual([]);
    });

    it('drops native items when the consumer stops a stream', async () => {
      const session = new ChatSession(broker(), { tools: [lookupBalance] });
      reply('streaming', ...firstTurn());

      const answer = session.sendStream(QUESTION, recovery);
      await answer.next();
      await answer.return(undefined);

      expect(session.getMessages().filter((each) => each.nativeItems !== undefined)).toEqual([]);
    });

    it('keeps the thinking of another provider with retainReasoning', async () => {
      const session = new ChatSession(new LlmBroker('qwen3', new OllamaGateway(url)), {
        retainReasoning: true,
      });
      const reply_ = (content: string, thinking: string): Reply =>
        json({
          message: { role: 'assistant', content, thinking },
          done: true,
          done_reason: 'stop',
        });
      replies.push(reply_('first', 'private thought'), reply_('second', 'another'));

      await session.send('one');
      await session.send('two');

      expect(session.getMessages()[2]).toMatchObject({
        content: 'first',
        thinking: 'private thought',
      });
      expect(sent[1].text).toContain('private thought');
    });

    it('never trims a call without its results', async () => {
      const countCharacters = {
        encode: (text: string) => Array.from(text, (_character, index) => index),
        decode: () => '',
        free: () => undefined,
      };
      const session = new ChatSession(broker(), {
        systemPrompt: 'rules',
        tools: [lookupBalance],
        retainReasoning: true,
        maxContext: 60,
        tokenizerGateway: countCharacters,
      });
      reply('ordinary', apiResponse([CALL]), apiResponse([message('answer')]), next);
      await session.send('first question');

      await session.send('a second question');

      expect(session.getMessages().map(({ role }) => role)).toEqual([
        'system',
        'assistant',
        'user',
        'assistant',
      ]);
      expect(sent[2].body.input).toEqual([
        { role: 'system', content: 'rules' },
        message('answer'),
        { role: 'user', content: 'a second question' },
      ]);
    });
  });

  it('continues a conversation with native items through other gateways', async () => {
    const messages = hi();
    const nativeTurn = apiResponse([
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'SENTINEL-sealed', summary: [] },
      CALL,
    ]);
    replies.push(json(nativeTurn), json(apiResponse([message('done')])));
    let answer: LlmMessage | undefined;
    unwrap(
      await broker().generate(
        messages,
        [lookupBalance],
        { retainReasoning: true },
        undefined,
        (final) => {
          answer = final;
        }
      )
    );
    if (!answer) throw new Error('no final message');
    messages.push(answer);
    const chat = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };
    replies.push(
      json(chat),
      json(chat),
      json({ message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' })
    );

    const others = [
      new OpenAIGateway('key', url, { api: 'chat_completions' }),
      new OMLXGateway(url),
      new OllamaGateway(url),
    ];
    for (const other of others) expect(isOk(await other.generate('gpt-4o', messages))).toBe(true);

    expect(messages.filter((each) => each.nativeItems !== undefined)).toHaveLength(2);
    for (const { text } of sent.slice(2)) {
      expect(text).not.toContain('SENTINEL-sealed');
      expect(text).not.toContain('nativeItems');
      expect(text).toContain('call_1');
    }
  });
});
