/**
 * LLM Broker - Main interface for LLM interactions with tool support
 */

import type { LlmGateway } from './gateway';
import {
  type LlmMessage,
  type CompletionConfig,
  Message,
  type ToolCall,
  type GatewayResponse,
  type StreamChunk,
} from './models';
import {
  type LlmTool,
  SerialToolRunner,
  type ToolDescriptor,
  type ToolCallExecution,
  type ToolCallOutcome,
  type ToolRunner,
  type ToolRunContext,
} from './tools';
import { type LlmStreamEvent, StreamEventError, type StreamEventsOptions } from './stream-events';
import { type Result, Ok, Err, isOk, ParseError, ToolError } from '../error';
import type { LlmResponseEvidence, TracerSystem } from '../tracer';
import { RecoveryError, RecoveryPolicyError } from './recovery';
import { completionEvidenceOf, incompleteCompletion } from './completion-evidence';
import { withoutNativeItems } from './native-items';
import { randomUUID } from 'node:crypto';

/** Carry the provider-reported evidence from a gateway response. */
function evidenceOf(reported: GatewayResponse): LlmResponseEvidence {
  return {
    usage: reported.usage,
    providerModel: reported.model,
    finishReason: reported.finishReason,
    metadata: reported.metadata,
  };
}

/** Carry the provider-reported evidence from the terminal event of a single-turn stream. */
function terminalEvidenceOf(
  terminal: Exclude<LlmStreamEvent, { type: 'content' }>
): LlmResponseEvidence {
  const evidence = terminal.type === 'completed' ? terminal.metadata : terminal.error.evidence;
  return {
    usage: evidence?.usage ?? undefined,
    providerModel: evidence?.providerModel ?? undefined,
    finishReason: evidence?.finishReason ?? undefined,
    metadata: evidence?.metadata ?? undefined,
  };
}

/**
 * The assistant message to keep for a response.
 *
 * It always has the native items, because without them a tool loop loses the model's reasoning
 * and the provider does not report it.
 */
function assistantMessageOf(response: GatewayResponse, config?: CompletionConfig): LlmMessage {
  const { content, toolCalls, finishReason, nativeItems } = response;
  const isComplete = finishReason === 'stop' || finishReason === 'tool_calls';
  const thinking = config?.retainReasoning && isComplete ? response.thinking : undefined;
  return {
    ...Message.assistant(content ?? '', toolCalls, thinking),
    ...(nativeItems && { nativeItems }),
  };
}

/** Receives the final assistant message of a call, with its native items. */
export type AssistantMessageObserver = (message: LlmMessage) => void;

/**
 * Main broker for LLM interactions with automatic tool execution and streaming support.
 *
 * @example
 * ```typescript
 * const gateway = new OllamaGateway();
 * const broker = new LlmBroker('qwen3:32b', gateway);
 *
 * const result = await broker.generate(
 *   [Message.user('What is TypeScript?')],
 *   [new DateResolverTool()]
 * );
 * ```
 */
export class LlmBroker {
  private readonly tracer?: TracerSystem;
  private readonly toolRunner: ToolRunner;

  /**
   * Creates a new LLM broker instance.
   *
   * @param model - The model name to use (e.g., 'qwen3:32b', 'gpt-4')
   * @param gateway - The gateway implementation for the LLM provider
   * @param tracer - Optional tracer system for recording LLM calls and responses
   * @param toolRunner - Optional tool execution strategy. Defaults to {@link SerialToolRunner}
   *   for backward compatibility; pass {@link ParallelToolRunner} to dispatch
   *   tool calls concurrently within a single assistant turn.
   */
  constructor(
    private readonly model: string,
    private readonly gateway: LlmGateway,
    tracer?: TracerSystem,
    toolRunner?: ToolRunner,
    private readonly toolContext?: ToolRunContext
  ) {
    this.tracer = tracer;
    this.toolRunner = toolRunner ?? new SerialToolRunner();
  }

  /** The metadata that names the API on every trace event of this gateway. */
  private apiMetadata(): Record<string, unknown> | undefined {
    const { completionApi } = this.gateway;
    return completionApi && { api: completionApi };
  }

  private traceCall(
    source: string,
    correlationId: string,
    messages: readonly LlmMessage[],
    config?: CompletionConfig,
    tools?: readonly ToolDescriptor[]
  ): void {
    this.tracer?.recordLlmCall(
      this.model,
      messages.map(withoutNativeItems),
      config?.temperature ?? 1.0,
      tools as Record<string, unknown>[] | undefined,
      correlationId,
      source,
      this.apiMetadata()
    );
  }

  private traceResponse(
    source: string,
    correlationId: string,
    startTime: number,
    content: string | null,
    toolCalls?: ToolCall[],
    evidence?: LlmResponseEvidence
  ): void {
    this.tracer?.recordLlmResponse(
      this.model,
      content ?? '',
      toolCalls,
      Date.now() - startTime,
      correlationId,
      source,
      { ...evidence, metadata: this.traceMetadata(evidence) }
    );
  }

  private traceMetadata(evidence?: LlmResponseEvidence): Record<string, unknown> | undefined {
    const api = this.apiMetadata();
    return api ? { ...evidence?.metadata, ...api } : evidence?.metadata;
  }

  /**
   * The error for a Responses completion that was refused, cut off or filtered.
   *
   * Other gateways return the text that they received, as they did before 4.0.
   */
  private unfinished(response: GatewayResponse): StreamEventError | undefined {
    return this.gateway.completionApi === 'responses' && response.finishReason !== 'stop'
      ? incompleteCompletion(completionEvidenceOf(response))
      : undefined;
  }

  private async runToolBatch(
    toolCalls: readonly ToolCall[],
    tools: readonly LlmTool[],
    corrId: string,
    source: string
  ): Promise<{ outcomes: ToolCallOutcome[]; messages: LlmMessage[]; parseFailures: number }> {
    const executions: ToolCallExecution[] = [];
    const argsByCallId = new Map<string, Record<string, unknown>>();
    const parseFailureMessages: LlmMessage[] = [];

    for (const toolCall of toolCalls) {
      try {
        const args = JSON.parse(toolCall.function.arguments) as Record<string, unknown>;
        argsByCallId.set(toolCall.id, args);
        executions.push({ id: toolCall.id, name: toolCall.function.name, args });
      } catch (err) {
        parseFailureMessages.push(
          Message.tool(
            JSON.stringify({
              error: err instanceof Error ? err.message : String(err),
            }),
            toolCall.id,
            toolCall.function.name
          )
        );
      }
    }

    const batchId = randomUUID();
    const batchStart = Date.now();

    const outcomes = await this.toolRunner.runBatch(executions, tools, {
      ...this.toolContext,
      correlationId: corrId,
      source,
      onCallComplete: (outcome) => {
        this.toolContext?.onCallComplete?.(outcome);
        if (!this.tracer) return;
        const args = argsByCallId.get(outcome.id) ?? {};
        const result = outcome.ok ? outcome.result : { error: outcome.error.message };
        this.tracer.recordToolCall(
          outcome.name,
          args,
          result,
          'LlmBroker',
          outcome.durationMs,
          corrId,
          source
        );
      },
    });

    const successCount = outcomes.filter((o) => o.ok).length;
    const failureCount = outcomes.length - successCount;

    if (this.tracer && (outcomes.length > 0 || parseFailureMessages.length > 0)) {
      this.tracer.recordToolBatch(
        batchId,
        executions.map((e) => e.name),
        successCount,
        failureCount + parseFailureMessages.length,
        Date.now() - batchStart,
        corrId,
        source
      );
    }

    const outcomeById = new Map(outcomes.map((o) => [o.id, o]));
    const messages: LlmMessage[] = [];
    for (const toolCall of toolCalls) {
      const outcome = outcomeById.get(toolCall.id);
      if (!outcome) {
        // Argument-parse failures were captured above in input order;
        // pull the next one.
        const parseMsg = parseFailureMessages.shift();
        if (parseMsg) {
          messages.push(parseMsg);
        }
        continue;
      }
      const content = outcome.ok
        ? JSON.stringify(outcome.result)
        : JSON.stringify({ error: outcome.error.message });
      messages.push(Message.tool(content, toolCall.id, toolCall.function.name));
    }

    return { outcomes, messages, parseFailures: parseFailureMessages.length };
  }

  /** Return one native response, without executing tools or extending caller history. */
  async generateResponse(
    messages: LlmMessage[],
    tools?: LlmTool[],
    config?: CompletionConfig,
    correlationId?: string
  ): Promise<Result<GatewayResponse, Error>> {
    const toolDescriptors = tools?.map((tool) => tool.descriptor());
    const corrId = correlationId || randomUUID();
    try {
      const source = 'LlmBroker.generateResponse';
      this.traceCall(source, corrId, messages, config, toolDescriptors);

      const startTime = Date.now();
      const result = await this.gateway.generate(this.model, messages, config, toolDescriptors);

      if (!isOk(result)) {
        return result;
      }

      const response = result.value;

      this.traceResponse(
        source,
        corrId,
        startTime,
        response.content,
        response.toolCalls,
        evidenceOf(response)
      );

      return Ok(response);
    } catch (error) {
      return Err(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Generate a text completion from the LLM with automatic recursive tool execution.
   * Recovery retains tool messages in caller history.
   *
   * When the LLM requests tool calls, this method automatically executes them and
   * recursively calls the LLM with the results until a final text response is obtained.
   *
   * @param messages - Conversation history as an array of messages
   * @param tools - Optional array of tools the LLM can call
   * @param config - Optional completion configuration (temperature, tokens, etc.)
   * @param correlationId - UUID for tracing related events
   * @param onAssistantMessage - Receives the final assistant message, with its native items
   * @returns Result containing the final text response or an error. A Responses completion that
   *   was refused, cut off or filtered is a StreamEventError with the reason `incomplete_completion`
   *
   * @example
   * ```typescript
   * const result = await broker.generate(
   *   [Message.user('What day is next Friday?')],
   *   [new DateResolverTool()],
   *   { temperature: 0.7 }
   * );
   *
   * if (isOk(result)) {
   *   console.log(result.value);
   * }
   * ```
   */
  async generate(
    messages: LlmMessage[],
    tools?: LlmTool[],
    config?: CompletionConfig,
    correlationId?: string,
    onAssistantMessage?: AssistantMessageObserver
  ): Promise<Result<string, Error>> {
    try {
      // Recovery or native retention keeps completed tool history after later failures.
      const currentMessages =
        config?.recovery || config?.retainReasoning ? messages : [...messages];
      let iterations = 0;

      const maxToolIterations =
        config?.maxToolIterations === null ? Infinity : (config?.maxToolIterations ?? 10);

      // Generate correlationId if not provided
      const corrId = correlationId || randomUUID();

      while (iterations < maxToolIterations) {
        const result = await this.generateResponse(currentMessages, tools, config, corrId);
        if (!isOk(result)) return result;
        const response = result.value;

        // If no tool calls, we're done
        if (!response.toolCalls || response.toolCalls.length === 0) {
          const unfinished = this.unfinished(response);
          if (unfinished) return Err(unfinished);
          onAssistantMessage?.(assistantMessageOf(response, config));
          return Ok(response.content ?? '');
        }

        // Without tools there are no results, so the calls must not enter the history.
        if (!tools) {
          return Err(new ToolError('LLM requested tool calls but no tools provided'));
        }

        const { messages: toolMessages } = await this.runToolBatch(
          response.toolCalls,
          tools,
          corrId,
          'LlmBroker.generate'
        );
        currentMessages.push(assistantMessageOf(response, config), ...toolMessages);

        iterations++;
      }

      return Err(new ToolError(`Maximum tool iterations (${maxToolIterations}) exceeded`));
    } catch (error) {
      if (error instanceof RecoveryError || error instanceof RecoveryPolicyError) return Err(error);
      return Err(
        new Error(`Failed to generate: ${error instanceof Error ? error.message : String(error)}`)
      );
    }
  }

  /**
   * Generate a structured object that conforms to a JSON schema.
   *
   * Forces the LLM to return a JSON object matching the provided schema.
   * The response is automatically parsed and type-cast to the specified type.
   *
   * @param messages - Conversation history as an array of messages
   * @param schema - JSON schema the response must conform to
   * @param config - Optional completion configuration
   * @param correlationId - UUID for tracing related events
   * @returns Result containing the parsed object or an error
   *
   * @example
   * ```typescript
   * interface Sentiment {
   *   sentiment: 'positive' | 'negative' | 'neutral';
   *   confidence: number;
   * }
   *
   * const schema = {
   *   type: 'object',
   *   properties: {
   *     sentiment: { type: 'string', enum: ['positive', 'negative', 'neutral'] },
   *     confidence: { type: 'number' }
   *   },
   *   required: ['sentiment', 'confidence']
   * };
   *
   * const result = await broker.generateObject<Sentiment>(
   *   [Message.user('I love TypeScript!')],
   *   schema
   * );
   * ```
   */
  async generateObject<T = Record<string, unknown>>(
    messages: LlmMessage[],
    schema: Record<string, unknown>,
    config?: CompletionConfig,
    correlationId?: string
  ): Promise<Result<T, Error>> {
    try {
      const corrId = correlationId || randomUUID();

      const objectConfig: CompletionConfig = {
        ...config,
        responseFormat: {
          type: 'json_object',
          schema,
        },
      };

      const source = 'LlmBroker.generateObject';
      this.traceCall(source, corrId, messages, config);

      const startTime = Date.now();
      const result = await this.gateway.generate(this.model, messages, objectConfig);

      if (!isOk(result)) {
        return result;
      }

      const response = result.value;

      this.traceResponse(
        source,
        corrId,
        startTime,
        response.content,
        undefined,
        evidenceOf(response)
      );

      const unfinished = this.unfinished(response);
      if (unfinished) return Err(unfinished);
      try {
        const parsed = JSON.parse(response.content ?? '') as T;
        return Ok(parsed);
      } catch (parseError) {
        return Err(
          new ParseError(
            `Failed to parse JSON response: ${parseError instanceof Error ? parseError.message : String(parseError)}`
          )
        );
      }
    } catch (error) {
      if (error instanceof RecoveryError || error instanceof RecoveryPolicyError) return Err(error);
      return Err(
        new Error(
          `Failed to generate object: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }

  /**
   * Generate a streaming completion with full recursive tool calling support.
   *
   * Yields content chunks as they arrive in real-time. When the LLM requests tool calls,
   * this method automatically executes them and recursively streams the follow-up response.
   * This provides immediate user feedback while still supporting complex tool workflows.
   *
   * @param messages - Conversation history as an array of messages
   * @param config - Optional completion configuration
   * @param tools - Optional array of tools the LLM can call
   * @param correlationId - UUID for tracing related events
   * @param onAssistantMessage - Receives the final assistant message, with its native items
   * @yields Result containing content chunks or errors
   *
   * @example
   * ```typescript
   * for await (const chunk of broker.generateStream(
   *   [Message.user('Tell me about tomorrow')],
   *   { temperature: 0.7 },
   *   [new DateResolverTool()]
   * )) {
   *   if (isOk(chunk)) {
   *     process.stdout.write(chunk.value);
   *   }
   * }
   * ```
   */
  async *generateStream(
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: LlmTool[],
    correlationId?: string,
    onAssistantMessage?: AssistantMessageObserver
  ): AsyncGenerator<Result<string, Error>> {
    const maxToolIterations =
      config?.maxToolIterations === null ? Infinity : (config?.maxToolIterations ?? 10);
    const corrId = correlationId || randomUUID();
    yield* this.generateStreamWithTools(
      messages,
      config,
      tools,
      corrId,
      maxToolIterations,
      onAssistantMessage
    );
  }

  private async *generateStreamWithTools(
    messages: LlmMessage[],
    config: CompletionConfig | undefined,
    tools: LlmTool[] | undefined,
    corrId: string,
    iterationsRemaining: number,
    onAssistantMessage?: AssistantMessageObserver
  ): AsyncGenerator<Result<string, Error>> {
    const maxToolIterations =
      config?.maxToolIterations === null ? Infinity : (config?.maxToolIterations ?? 10);

    if (iterationsRemaining <= 0) {
      yield Err(new ToolError(`Maximum tool iterations (${maxToolIterations}) exceeded`));
      return;
    }

    const toolDescriptors = tools?.map((t) => t.descriptor());
    const currentMessages = config?.recovery || config?.retainReasoning ? messages : [...messages];
    let accumulatedContent = '';
    let accumulatedReasoning: string | undefined;
    let reasoningComplete = true;
    const accumulatedToolCalls: ToolCall[] = [];
    const assistantMessage = ({ finishReason, nativeItems }: StreamChunk): LlmMessage =>
      assistantMessageOf(
        {
          content: accumulatedContent,
          toolCalls: accumulatedToolCalls.length > 0 ? accumulatedToolCalls : undefined,
          thinking: reasoningComplete ? accumulatedReasoning : undefined,
          finishReason,
          nativeItems,
        },
        config
      );

    const source = 'LlmBroker.generateStream';
    this.traceCall(source, corrId, currentMessages, config, toolDescriptors);

    const startTime = Date.now();

    // Stream from gateway and accumulate
    for await (const chunkResult of this.gateway.generateStream(
      this.model,
      currentMessages,
      config,
      toolDescriptors
    )) {
      if (!isOk(chunkResult)) {
        reasoningComplete = false;
        yield chunkResult;
        if (config?.recovery) return;
        continue;
      }

      const chunk = chunkResult.value;
      if (config?.retainReasoning && chunk.reasoning !== undefined) {
        accumulatedReasoning = (accumulatedReasoning ?? '') + chunk.reasoning;
      }

      // Yield content chunks immediately
      if (chunk.content) {
        accumulatedContent += chunk.content;
        yield Ok(chunk.content);
      }

      // Accumulate tool calls
      if (chunk.toolCalls) {
        accumulatedToolCalls.push(...chunk.toolCalls);
      }

      // Check if stream is done
      if (chunk.done && accumulatedToolCalls.length > 0) {
        this.traceResponse(source, corrId, startTime, accumulatedContent, accumulatedToolCalls);

        // Tool calls present - execute and recursively stream
        if (!tools) {
          yield Err(new ToolError('LLM requested tool calls but no tools provided'));
          return;
        }

        const { messages: toolMessages } = await this.runToolBatch(
          accumulatedToolCalls,
          tools,
          corrId,
          source
        );
        currentMessages.push(assistantMessage(chunk), ...toolMessages);

        // Recursively stream with updated messages
        yield* this.generateStreamWithTools(
          currentMessages,
          config,
          tools,
          corrId,
          iterationsRemaining - 1,
          onAssistantMessage
        );
        if (config?.recovery) return;
      } else if (chunk.done) {
        this.traceResponse(source, corrId, startTime, accumulatedContent);
        onAssistantMessage?.(assistantMessage(chunk));
      }
    }
  }

  /**
   * Stream one turn as events that end in exactly one terminal event.
   *
   * Yields `content` events in order, then either `completed` (the provider finished with
   * `stop` and sent its terminal marker) or `error`. Content yielded before an `error` is
   * evidence of what the provider sent, not a result: do not act on it.
   *
   * The call supplies no tools, forces zero tool iterations, and never retries. It sends one
   * HTTP request. Stopping iteration (`break`, `return()`) cancels that request, and so does
   * aborting `options.signal`. A gateway without `generateStreamEvents` yields a
   * `stream_events_unsupported` error before any request.
   *
   * @param messages - Complete conversation for this turn
   * @param config - Optional completion configuration, including `responseFormat`
   * @param options - Optional correlation id and abort signal
   *
   * @example
   * ```typescript
   * let text = '';
   * for await (const event of broker.generateStreamEvents([Message.user('Summarize this')])) {
   *   if (event.type === 'content') text += event.text;
   *   if (event.type === 'completed') console.log(text, event.metadata.usage);
   *   if (event.type === 'error') console.error(event.error.reason, event.error.evidence);
   * }
   * ```
   */
  async *generateStreamEvents(
    messages: LlmMessage[],
    config?: CompletionConfig,
    options: StreamEventsOptions = {}
  ): AsyncGenerator<LlmStreamEvent> {
    if (!this.gateway.generateStreamEvents) {
      yield {
        type: 'error',
        error: new StreamEventError(
          'stream_events_unsupported',
          `${this.gateway.constructor.name} does not support generateStreamEvents`
        ),
      };
      return;
    }

    const source = 'LlmBroker.generateStreamEvents';
    const corrId = options.correlationId ?? randomUUID();
    this.traceCall(source, corrId, messages, config);

    const startTime = Date.now();
    let content = '';
    const recordResponse = (terminal: Exclude<LlmStreamEvent, { type: 'content' }>): void =>
      this.traceResponse(
        source,
        corrId,
        startTime,
        content,
        undefined,
        terminalEvidenceOf(terminal)
      );

    const events = this.gateway.generateStreamEvents(
      this.model,
      messages,
      { ...config, maxToolIterations: 0 },
      options.signal
    );
    for await (const event of events) {
      if (event.type === 'content') {
        content += event.text;
        yield event;
        continue;
      }
      recordResponse(event);
      yield event;
      return;
    }

    const incomplete: LlmStreamEvent = {
      type: 'error',
      error: new StreamEventError(
        'incomplete_stream',
        'The gateway ended the stream without a terminal event'
      ),
    };
    recordResponse(incomplete);
    yield incomplete;
  }

  /**
   * List all available models from the gateway.
   *
   * @returns Result containing array of model names or an error
   *
   * @example
   * ```typescript
   * const result = await broker.listModels();
   * if (isOk(result)) {
   *   console.log('Available models:', result.value);
   * }
   * ```
   */
  async listModels(): Promise<Result<string[], Error>> {
    return this.gateway.listModels();
  }

  /**
   * Get the current model name being used by this broker.
   *
   * @returns The model name string
   */
  getModel(): string {
    return this.model;
  }

  /**
   * Get the gateway instance used by this broker.
   *
   * @returns The LlmGateway implementation
   */
  getGateway(): LlmGateway {
    return this.gateway;
  }
}
