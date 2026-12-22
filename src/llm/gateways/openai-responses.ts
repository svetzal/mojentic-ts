/**
 * OpenAI Responses API: one request to `/responses` for each completion.
 *
 * The output items of a response hold the model's encrypted reasoning. They come back on
 * `nativeItems`, and the next request returns them unchanged. Errors keep provider payloads in
 * properties that default formatting does not print, because a payload can repeat those items.
 */

import { Err, GatewayError, type Result } from '../../error';
import type { CompletionConfig, GatewayResponse, LlmMessage, StreamChunk } from '../models';
import { recoverCompletion } from '../recovery';
import { type LlmStreamEvent, StreamEventError } from '../stream-events';
import { StreamTiming } from '../stream-timing';
import { recoverStreamChunks, recoverStreamEvents } from '../streaming-recovery';
import type { ToolDescriptor } from '../tools';
import { readLines } from './openai-chat-protocol';
import type { OpenAIConnection } from './openai-connection';
import {
  decodeResponse,
  observeResponseBody,
  responsesRequestError,
  toResponsesRequest,
} from './openai-responses-protocol';
import {
  RESPONSES_FRAMING,
  responsesEventParser,
  responsesRecoveryParser,
  responsesStreamChunks,
} from './openai-responses-stream';
import { parseJson, streamCompletionEvents } from './stream-event-transport';

/** Keep a property readable, but leave it out of `console.log` and `JSON.stringify`. */
function hide<T extends object>(target: T, key: keyof T): T {
  return Object.defineProperty(target, key, { enumerable: false });
}

async function httpError(response: Response): Promise<GatewayError> {
  const body = await response.text();
  return hide(
    new GatewayError(
      `OpenAI API error: ${response.status} ${response.statusText}. Read body for the provider's reason.`,
      response.status,
      body
    ),
    'body'
  );
}

function requestFailed(cause: unknown): GatewayError {
  return new GatewayError(
    `OpenAI request failed: ${cause instanceof Error ? cause.message : String(cause)}`
  );
}

/** The default completion API of the OpenAI gateway. */
export class OpenAIResponses {
  constructor(private readonly connection: OpenAIConnection) {}

  async generate(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: ToolDescriptor[]
  ): Promise<Result<GatewayResponse, Error>> {
    const requestError = responsesRequestError(messages, config);
    if (requestError) return Err(requestError);

    const body = toResponsesRequest(model, messages, config, tools);
    const structured = config?.responseFormat?.type === 'json_object';
    const decode = (json: unknown): Result<GatewayResponse, StreamEventError> => {
      const decoded = decodeResponse(json, model, structured);
      if (decoded.ok) return decoded;
      const { reason, message, detail } = decoded.error;
      return Err(hide(new StreamEventError(reason, message, { detail }), 'detail'));
    };
    if (config?.recovery) {
      return recoverCompletion(
        'openai',
        this.connection.url('/responses'),
        this.connection.headers(),
        body,
        config.recovery,
        (json) => {
          const decoded = decode(json);
          if (!decoded.ok) throw decoded.error;
          return decoded.value;
        },
        structured,
        undefined,
        observeResponseBody
      );
    }
    try {
      const response = await this.post(body);
      if (!response.ok) return Err(await httpError(response));
      return decode(parseJson(await response.text())?.value);
    } catch (cause) {
      return Err(requestFailed(cause));
    }
  }

  /** Text as it arrives, then one chunk with the tool calls and native items, or an error. */
  async *generateStream(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: ToolDescriptor[]
  ): AsyncGenerator<Result<StreamChunk, Error>> {
    const requestError = responsesRequestError(messages, config);
    if (requestError) {
      yield Err(requestError);
      return;
    }
    const body = { ...toResponsesRequest(model, messages, config, tools), stream: true };
    if (config?.recovery) {
      yield* recoverStreamChunks(
        'openai',
        this.connection.url('/responses'),
        this.connection.headers(),
        body,
        config.recovery,
        () => responsesRecoveryParser(model),
        RESPONSES_FRAMING
      );
      return;
    }
    const timing = new StreamTiming();
    for await (const result of this.streamChunks(model, body, timing)) {
      if (!result.ok && result.error instanceof StreamEventError) hide(result.error, 'detail');
      yield timing.chunk(result);
    }
  }

  private async *streamChunks(
    model: string,
    body: Record<string, unknown>,
    timing: StreamTiming
  ): AsyncGenerator<Result<StreamChunk, Error>> {
    try {
      timing.start();
      const response = await this.post(body);
      if (!response.ok) {
        yield Err(await httpError(response));
        return;
      }
      if (!response.body) {
        yield Err(new GatewayError('The response has no body'));
        return;
      }
      yield* responsesStreamChunks(timing.lines(readLines(response.body)), model);
    } catch (cause) {
      yield Err(requestFailed(cause));
    }
  }

  /** One turn without tools. A function call from the provider is an error. */
  async *generateStreamEvents(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    signal?: AbortSignal
  ): AsyncGenerator<LlmStreamEvent> {
    const requestError = responsesRequestError(messages, config);
    if (requestError) {
      const error = new StreamEventError('request_failed', requestError.message, {
        detail: requestError,
      });
      yield { type: 'error', error };
      return;
    }
    const request = {
      url: this.connection.url('/responses'),
      headers: this.connection.headers(),
      body: { ...toResponsesRequest(model, messages, config), stream: true },
    };
    const parser = responsesEventParser(model);
    if (config?.recovery) {
      const signals = [signal, config.recovery.signal].filter((each) => each !== undefined);
      yield* recoverStreamEvents(
        'openai',
        request.url,
        request.headers,
        request.body,
        { ...config.recovery, signal: signals.length > 0 ? AbortSignal.any(signals) : undefined },
        parser,
        RESPONSES_FRAMING
      );
      return;
    }
    const events = streamCompletionEvents({ ...request, dropsPartialLine: true }, parser, signal);
    for await (const event of events) {
      if (event.type === 'error') hide(event.error, 'detail');
      yield event;
    }
  }

  private post(body: Record<string, unknown>): Promise<Response> {
    return fetch(this.connection.url('/responses'), {
      method: 'POST',
      headers: this.connection.headers(),
      body: JSON.stringify(body),
    });
  }
}
