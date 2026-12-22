/**
 * OpenAI Chat Completions: requests adapted through the model registry, sent to
 * `/chat/completions`.
 */

import { z } from 'zod';
import { recoverStreamChunks, recoverStreamEvents } from '../streaming-recovery';
import { streamParser } from '../streaming-recovery-protocol';
import { StreamTiming } from '../stream-timing';
import { recoverCompletion } from '../recovery';
import type { LlmMessage, CompletionConfig, GatewayResponse, StreamChunk } from '../models';
import type { ToolDescriptor } from '../tools';
import { type Result, Ok, Err, GatewayError, ValidationError } from '../../error';
import { adaptMessagesToOpenAI } from './openai-messages-adapter';
import {
  type OpenAIResponseToolCall,
  parseOpenAILegacyStream,
  parseOpenAIToolCalls,
  readLines,
  toOpenAIResponseFormat,
  toOpenAITools,
} from './openai-chat-protocol';
import {
  getModelRegistry,
  getTokenLimitParam,
  supportsTemperature,
  ModelType,
} from './openai-model-registry';
import type { OpenAIConnection } from './openai-connection';
import { openAIReasoningError, toOpenAIEffort } from './openai-reasoning';
import { type LlmStreamEvent, StreamEventError } from '../stream-events';
import { parseOpenAIStreamLine, toCompletionUsage } from './openai-stream-protocol';
import { streamCompletionEvents } from './stream-event-transport';

interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

interface OpenAIResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  system_fingerprint?: string;
  choices: Array<{
    index: number;
    message: {
      role: string;
      content: string | null;
      tool_calls?: OpenAIResponseToolCall[];
    };
    finish_reason: string;
  }>;
  usage?: OpenAIUsage;
}

/** Collect the provider-reported response fields that have no dedicated slot. */
function responseMetadata(
  data: Partial<Pick<OpenAIResponse, 'id' | 'created' | 'system_fingerprint'>>
): Record<string, unknown> {
  const metadata: Record<string, unknown> = { id: data.id, created: data.created };
  if (data.system_fingerprint !== undefined) {
    metadata.system_fingerprint = data.system_fingerprint;
  }
  return metadata;
}

const recoveredOpenAISchema = z.object({
  id: z.string().optional(),
  created: z.number().optional(),
  model: z.string().optional(),
  system_fingerprint: z.string().optional(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({
          content: z.string().nullable(),
          tool_calls: z
            .array(
              z.object({
                id: z.string(),
                type: z.literal('function'),
                function: z.object({ name: z.string(), arguments: z.string() }),
              })
            )
            .optional(),
        }),
      })
    )
    .min(1),
  usage: z
    .object({ prompt_tokens: z.number(), completion_tokens: z.number(), total_tokens: z.number() })
    .optional(),
});
function decodeRecoveredOpenAI(json: unknown): GatewayResponse {
  const data = recoveredOpenAISchema.parse(json);
  const choice = data.choices[0];
  return {
    content: choice.message.content ?? '',
    toolCalls: parseOpenAIToolCalls(choice.message.tool_calls),
    finishReason: choice.finish_reason ?? undefined,
    model: data.model,
    usage: data.usage && toCompletionUsage(data.usage),
    metadata: responseMetadata(data),
  };
}

/** Chat Completions has no field that returns reasoning to the model. */
function configurationErrorOf(
  messages: readonly LlmMessage[],
  config?: CompletionConfig
): ValidationError | undefined {
  if (config?.retainReasoning) {
    return new ValidationError(
      'OpenAI Chat Completions does not support retainReasoning; use the Responses API',
      'retainReasoning'
    );
  }
  return openAIReasoningError(messages, config);
}

/** The legacy completion API. Other servers copy it, so callers can still select it. */
export class OpenAIChatCompletions {
  private readonly modelRegistry = getModelRegistry();

  constructor(private readonly connection: OpenAIConnection) {}

  /**
   * Adapt parameters based on the model type and capabilities.
   */
  private adaptParametersForModel(
    model: string,
    args: Record<string, unknown>
  ): Record<string, unknown> {
    const adaptedArgs = { ...args };
    const capabilities = this.modelRegistry.getModelCapabilities(model);

    // Handle token limit parameter conversion
    if ('maxTokens' in adaptedArgs && adaptedArgs.maxTokens !== undefined) {
      const tokenParam = getTokenLimitParam(capabilities);
      if (tokenParam !== 'max_tokens') {
        // Convert max_tokens to max_completion_tokens for reasoning models
        adaptedArgs.maxCompletionTokens = adaptedArgs.maxTokens;
        delete adaptedArgs.maxTokens;
      }
    }

    // Validate tool usage for models that don't support tools
    if (
      'tools' in adaptedArgs &&
      adaptedArgs.tools &&
      Array.isArray(adaptedArgs.tools) &&
      adaptedArgs.tools.length > 0 &&
      !capabilities.supportsTools
    ) {
      console.warn(
        `Model ${model} does not support tools, removing tool configuration (${(adaptedArgs.tools as unknown[]).length} tools)`
      );
      adaptedArgs.tools = undefined;
    }

    // Handle temperature restrictions for specific models
    if ('temperature' in adaptedArgs && adaptedArgs.temperature !== undefined) {
      const temperature = adaptedArgs.temperature as number;

      if (capabilities.supportedTemperatures !== undefined) {
        if (
          Array.isArray(capabilities.supportedTemperatures) &&
          capabilities.supportedTemperatures.length === 0
        ) {
          // Model doesn't support temperature parameter at all - remove it
          console.warn(
            `Model ${model} does not support temperature parameter at all (requested: ${temperature})`
          );
          delete adaptedArgs.temperature;
        } else if (!supportsTemperature(capabilities, temperature)) {
          // Model supports temperature but not this specific value - use default
          const defaultTemp = 1.0;
          console.warn(
            `Model ${model} does not support requested temperature ${temperature}, using default ${defaultTemp}`
          );
          adaptedArgs.temperature = defaultTemp;
        }
      }
    }

    return adaptedArgs;
  }

  /**
   * Validate that the parameters are compatible with the model.
   */
  private validateModelParameters(model: string, args: Record<string, unknown>): void {
    const capabilities = this.modelRegistry.getModelCapabilities(model);

    // Warning for tools on reasoning models that don't support them
    if (
      capabilities.modelType === ModelType.REASONING &&
      !capabilities.supportsTools &&
      'tools' in args &&
      args.tools &&
      Array.isArray(args.tools) &&
      args.tools.length > 0
    ) {
      console.warn(
        `Reasoning model ${model} may not support tools (${args.tools.length} tools provided)`
      );
    }

    // Validate token limits (check both possible parameter names)
    const tokenValue =
      (args.maxTokens as number | undefined) || (args.maxCompletionTokens as number | undefined);
    if (tokenValue && capabilities.maxOutputTokens) {
      if (tokenValue > capabilities.maxOutputTokens) {
        console.warn(
          `Requested token limit ${tokenValue} exceeds model maximum ${capabilities.maxOutputTokens} for ${model}`
        );
      }
    }
  }

  /**
   * Build the chat completions request body shared by streaming and non-streaming calls.
   */
  private buildRequestBody(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: ToolDescriptor[]
  ): Record<string, unknown> {
    const args: Record<string, unknown> = {
      model,
      messages,
      objectModel: config?.responseFormat?.schema,
      tools,
      temperature: config?.temperature,
      numCtx: config?.numCtx,
      maxTokens: config?.maxTokens,
    };

    const adaptedArgs = this.adaptParametersForModel(model, args);
    this.validateModelParameters(model, adaptedArgs);

    const requestBody: Record<string, unknown> = {
      model: adaptedArgs.model,
      messages: adaptMessagesToOpenAI(messages),
    };

    if (adaptedArgs.temperature !== undefined) {
      requestBody.temperature = adaptedArgs.temperature;
    }

    if (config?.topP !== undefined) requestBody.top_p = config.topP;
    if (config?.frequencyPenalty !== undefined)
      requestBody.frequency_penalty = config.frequencyPenalty;
    if (config?.presencePenalty !== undefined)
      requestBody.presence_penalty = config.presencePenalty;

    const responseFormat = toOpenAIResponseFormat(config?.responseFormat);
    if (responseFormat) {
      requestBody.response_format = responseFormat;
    }

    if (adaptedArgs.tools && Array.isArray(adaptedArgs.tools) && adaptedArgs.tools.length > 0) {
      requestBody.tools = toOpenAITools(adaptedArgs.tools as ToolDescriptor[]);
    }

    if ('maxTokens' in adaptedArgs && adaptedArgs.maxTokens !== undefined) {
      requestBody.max_tokens = adaptedArgs.maxTokens;
    } else if (
      'maxCompletionTokens' in adaptedArgs &&
      adaptedArgs.maxCompletionTokens !== undefined
    ) {
      requestBody.max_completion_tokens = adaptedArgs.maxCompletionTokens;
    }

    if (config?.reasoningEffort !== undefined) {
      requestBody.reasoning_effort = toOpenAIEffort(config.reasoningEffort);
    }

    return requestBody;
  }

  /** Return Err(ValidationError) before HTTP for unsupported reasoning controls. */
  async generate(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: ToolDescriptor[]
  ): Promise<Result<GatewayResponse, Error>> {
    const configurationError = configurationErrorOf(messages, config);
    if (configurationError) return Err(configurationError);
    if (config?.recovery) {
      return recoverCompletion(
        'openai',
        this.connection.url('/chat/completions'),
        this.connection.headers(),
        this.buildRequestBody(model, messages, config, tools),
        config.recovery,
        decodeRecoveredOpenAI,
        config.responseFormat?.type === 'json_object'
      );
    }
    try {
      const requestBody = this.buildRequestBody(model, messages, config, tools);

      const response = await fetch(this.connection.url('/chat/completions'), {
        method: 'POST',
        headers: this.connection.headers(),
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        const errorText = await response.text();
        return Err(
          new GatewayError(
            `OpenAI API error: ${response.status} ${response.statusText} - ${errorText}`,
            response.status
          )
        );
      }

      const data = (await response.json()) as OpenAIResponse;

      const message = data.choices[0]?.message;
      if (!message) {
        return Err(new GatewayError('No message in OpenAI response'));
      }

      const gatewayResponse: GatewayResponse = {
        content: message.content || '',
        toolCalls: parseOpenAIToolCalls(message.tool_calls),
        finishReason: data.choices[0]?.finish_reason,
        model: data.model,
        metadata: responseMetadata(data),
      };

      if (data.usage) {
        gatewayResponse.usage = toCompletionUsage(data.usage);
      }

      return Ok(gatewayResponse);
    } catch (error) {
      return Err(
        new GatewayError(
          `Failed to generate completion: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }

  /**
   * Stream legacy chunks with monotonic client timings in terminal evidence and error.evidence.
   * Thinking and tool arguments count for timing even when the legacy parser does not yield them.
   * Unsupported reasoning controls yield Err(ValidationError) before dispatch.
   * Recovery remains opt-in; provider metrics and chunk delivery retain their existing behavior.
   */
  async *generateStream(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: ToolDescriptor[]
  ): AsyncGenerator<Result<StreamChunk, Error>> {
    const configurationError = configurationErrorOf(messages, config);
    if (configurationError) {
      yield Err(configurationError);
      return;
    }
    const timing = new StreamTiming(parseOpenAIStreamLine);
    for await (const result of this.generateStreamChunks(model, messages, config, tools, timing)) {
      yield config?.recovery ? result : timing.chunk(result);
    }
  }

  private async *generateStreamChunks(
    model: string,
    messages: LlmMessage[],
    config: CompletionConfig | undefined,
    tools: ToolDescriptor[] | undefined,
    timing: StreamTiming
  ): AsyncGenerator<Result<StreamChunk, Error>> {
    try {
      // Check if model supports streaming
      const capabilities = this.modelRegistry.getModelCapabilities(model);
      if (!capabilities.supportsStreaming) {
        yield Err(new GatewayError(`Model ${model} does not support streaming`));
        return;
      }

      if (config?.recovery) {
        yield* recoverStreamChunks(
          'openai',
          this.connection.url('/chat/completions'),
          this.connection.headers(),
          { ...this.buildRequestBody(model, messages, config, tools), stream: true },
          config.recovery,
          () => streamParser('openai', parseOpenAIStreamLine)
        );
        return;
      }
      const requestBody = {
        ...this.buildRequestBody(model, messages, config, tools),
        stream: true,
      };

      timing.start();
      const response = await fetch(this.connection.url('/chat/completions'), {
        method: 'POST',
        headers: this.connection.headers(),
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        const errorText = await response.text();
        yield Err(
          new GatewayError(
            `OpenAI API error: ${response.status} ${response.statusText} - ${errorText}`,
            response.status
          )
        );
        return;
      }

      if (!response.body) {
        yield Err(new GatewayError('No response body'));
        return;
      }

      for await (const chunk of parseOpenAILegacyStream(timing.lines(readLines(response.body)))) {
        yield Ok(chunk);
      }
    } catch (error) {
      yield Err(
        new GatewayError(
          `Failed to generate stream: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }

  /**
   * Stream one completion as content events ending in exactly one terminal event.
   *
   * Sends one request with no tools and asks the provider to report usage. Success needs a
   * `stop` finish reason followed by `data: [DONE]`. Stopping iteration or aborting `signal`
   * cancels the request. Unsupported reasoning controls emit request_failed with
   * a ValidationError detail before HTTP, including when recovery is configured.
   */
  async *generateStreamEvents(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    signal?: AbortSignal
  ): AsyncGenerator<LlmStreamEvent> {
    const configurationError = configurationErrorOf(messages, config);
    if (configurationError) {
      yield {
        type: 'error',
        error: new StreamEventError('request_failed', configurationError.message, {
          detail: configurationError,
        }),
      };
      return;
    }
    if (config?.recovery) {
      yield* recoverStreamEvents(
        'openai',
        this.connection.url('/chat/completions'),
        this.connection.headers(),
        {
          ...this.buildRequestBody(model, messages, config),
          stream: true,
          stream_options: { include_usage: true },
        },
        {
          ...config.recovery,
          signal:
            signal && config.recovery.signal
              ? AbortSignal.any([signal, config.recovery.signal])
              : (signal ?? config.recovery.signal),
        },
        parseOpenAIStreamLine
      );
      return;
    }
    yield* streamCompletionEvents(
      {
        url: this.connection.url('/chat/completions'),
        headers: this.connection.headers(),
        body: {
          ...this.buildRequestBody(model, messages, config),
          stream: true,
          stream_options: { include_usage: true },
        },
      },
      parseOpenAIStreamLine,
      signal
    );
  }
}
