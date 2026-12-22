/**
 * OpenAI Responses API server-sent events, without I/O.
 *
 * The stream has no `[DONE]` marker: only a terminal event ends it. Tool calls and native items
 * come from the terminal event's response, because earlier events can hold incomplete items.
 */

import { z } from 'zod';
import { Err, Ok, type Result } from '../../error';
import { completionEvidenceOf, incompleteCompletion } from '../completion-evidence';
import type { GatewayResponse, StreamChunk } from '../models';
import type { SemanticProgress } from '../recovery';
import { StreamEventError } from '../stream-events';
import {
  add,
  type Frame,
  NO_EVIDENCE,
  type Parser,
  type StreamFraming,
  zero,
} from '../streaming-recovery-protocol';
import { decodeResponse, providerFault, type ResponseFault } from './openai-responses-protocol';
import { fail, finish, type LineParser, nothing, parseJson } from './stream-event-transport';

type ResponsesEvent =
  | { readonly kind: 'ignored' }
  | { readonly kind: 'content'; readonly text: string }
  | { readonly kind: 'tool_arguments'; readonly index: number; readonly text: string }
  | { readonly kind: 'tool_call' }
  | { readonly kind: 'finished'; readonly response: GatewayResponse }
  | { readonly kind: 'failed'; readonly error: StreamEventError };

const eventSchema = z.looseObject({ type: z.string() });
const deltaSchema = z.object({ delta: z.string(), output_index: z.number().default(0) });
const callDoneSchema = z.object({ item: z.object({ type: z.literal('function_call') }) });
const TERMINAL = ['response.completed', 'response.incomplete', 'response.failed'];
const IGNORED: ResponsesEvent = { kind: 'ignored' };

function failed({ reason, message, detail }: ResponseFault): ResponsesEvent {
  return { kind: 'failed', error: new StreamEventError(reason, message, { detail }) };
}

function invalidEvent(message: string, detail: unknown): ResponsesEvent {
  return failed({ reason: 'invalid_stream_event', message, detail });
}

/** Parse one complete line. Event names, comments and blank lines carry nothing. */
function parseResponsesLine(line: string, model: string): ResponsesEvent {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return IGNORED;

  const payload = trimmed.slice('data:'.length).trim();
  const event = eventSchema.safeParse(parseJson(payload)?.value);
  if (!event.success) return invalidEvent('Stream line is not a JSON event', payload);

  const { type } = event.data;
  if (TERMINAL.includes(type)) {
    const decoded = decodeResponse(event.data.response, model);
    return decoded.ok ? { kind: 'finished', response: decoded.value } : failed(decoded.error);
  }
  if (type === 'error') return failed(providerFault(event.data));
  if (type === 'response.output_item.done') {
    return callDoneSchema.safeParse(event.data).success ? { kind: 'tool_call' } : IGNORED;
  }
  if (type === 'response.output_text.delta' || type === 'response.function_call_arguments.delta') {
    const delta = deltaSchema.safeParse(event.data);
    if (!delta.success) return invalidEvent('Stream delta has no text', event.data);
    const { delta: text, output_index: index } = delta.data;
    if (text === '') return IGNORED;
    return type === 'response.output_text.delta'
      ? { kind: 'content', text }
      : { kind: 'tool_arguments', index, text };
  }
  return IGNORED;
}

/** The single-turn events API: text, then one terminal event. A function call is an error. */
export function responsesEventParser(model: string): LineParser {
  return (line, evidence) => {
    const event = parseResponsesLine(line, model);
    switch (event.kind) {
      case 'content':
        return { events: [{ type: 'content', text: event.text }], evidence };
      case 'tool_call':
        return fail('unexpected_tool_calls', 'Provider requested a tool call', evidence);
      case 'failed':
        return { events: [{ type: 'error', error: event.error }], evidence };
      case 'finished': {
        const reported = completionEvidenceOf(event.response);
        return reported.finishReason === 'tool_calls'
          ? fail('unexpected_tool_calls', 'Provider requested a tool call', reported)
          : finish([], reported);
      }
      default:
        return nothing(evidence);
    }
  };
}

/** The last chunk of a finished response, or the error for one that did not finish. */
function terminalChunk(response: GatewayResponse): Result<StreamChunk, StreamEventError> {
  const { finishReason, toolCalls, nativeItems } = response;
  const evidence = completionEvidenceOf(response);
  return finishReason === 'stop' || finishReason === 'tool_calls'
    ? Ok({ done: true, finishReason, toolCalls, nativeItems, evidence })
    : Err(incompleteCompletion(evidence));
}

/** Turn the lines of a stream into chunks: text as it arrives, then one terminal result. */
export async function* responsesStreamChunks(
  lines: AsyncIterable<string>,
  model: string
): AsyncGenerator<Result<StreamChunk, Error>> {
  for await (const line of lines) {
    const event = parseResponsesLine(line, model);
    if (event.kind === 'content') yield Ok({ content: event.text, done: false });
    if (event.kind === 'failed') {
      yield Err(event.error);
      return;
    }
    if (event.kind === 'finished') {
      yield terminalChunk(event.response);
      return;
    }
  }
  yield Err(new StreamEventError('incomplete_stream', 'The stream ended without a terminal event'));
}

/** The chunk parser for streams with recovery, which also reports argument fragments. */
export function responsesRecoveryParser(model: string): Parser<Result<StreamChunk, Error>> {
  const frame = (changes: Partial<Frame<Result<StreamChunk, Error>>>) => ({
    deliveries: [],
    evidence: NO_EVIDENCE,
    valid: true,
    done: false,
    ...changes,
  });
  const delivery = (chunk: StreamChunk, semantic: Partial<SemanticProgress>) =>
    frame({ deliveries: [{ value: Ok(chunk), semantic: { ...zero(), ...semantic } }] });
  return {
    parse: (line) => {
      const event = parseResponsesLine(line, model);
      switch (event.kind) {
        case 'content':
          return delivery(
            { done: false, content: event.text },
            { contentBytes: Buffer.byteLength(event.text) }
          );
        case 'tool_arguments': {
          const fragment = { index: event.index, function: { arguments: event.text } };
          return delivery({ done: false, toolCallFragments: [fragment] }, { toolFragments: 1 });
        }
        case 'failed':
          return frame({ error: event.error });
        case 'finished': {
          const evidence = completionEvidenceOf(event.response);
          const terminal = terminalChunk(event.response);
          return terminal.ok
            ? frame({
                evidence,
                terminal,
                done: true,
                completedToolCalls: event.response.toolCalls?.length ?? 0,
              })
            : frame({ evidence, error: terminal.error, done: true });
        }
        default:
          return frame({ valid: false });
      }
    },
  };
}

/** Counts output in complete lines only, which are the lines that a parser can deliver. */
class ResponsesProgressObserver {
  private readonly decoder = new TextDecoder();
  private pending = '';
  private observed = zero();

  observe(bytes: Uint8Array): SemanticProgress {
    const lines = (this.pending + this.decoder.decode(bytes, { stream: true })).split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) this.observed = add(this.observed, progressIn(line));
    return this.observed;
  }
}

const progressSchema = z.object({ type: z.string(), delta: z.string().optional() });

function progressIn(line: string): SemanticProgress {
  const json = parseJson(line.trim().replace(/^data:/, ''))?.value;
  const event = progressSchema.safeParse(json).data;
  if (event?.type === 'response.output_text.delta')
    return { ...zero(), contentBytes: Buffer.byteLength(event.delta ?? '') };
  if (event?.type === 'response.function_call_arguments.delta')
    return { ...zero(), toolFragments: event.delta ? 1 : 0 };
  if (event?.type === 'response.output_item.done')
    return { ...zero(), completedToolCalls: callDoneSchema.safeParse(json).success ? 1 : 0 };
  return zero();
}

/** A line counts only when its newline arrives, so a stream cut inside a line has no last line. */
export const RESPONSES_FRAMING: StreamFraming = {
  observer: () => new ResponsesProgressObserver(),
  dropsPartialLine: true,
};
