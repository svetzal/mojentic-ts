/**
 * Gateway interface and implementations for LLM providers
 */

import type { LlmMessage, CompletionConfig, GatewayResponse, StreamChunk } from './models';
import type { ModelContextWindow } from './model-context';
import type { ToolDescriptor } from './tools';
import type { Result } from '../error';
import type { LlmStreamEvent } from './stream-events';
import type { CompletionRecoveryCapabilities } from './recovery-capabilities';

/** An OpenAI completion API. Chat Completions is the legacy one. */
export type CompletionApi = 'responses' | 'chat_completions';

/**
 * Interface for LLM gateway implementations
 */
export interface LlmGateway {
  /** The OpenAI API that completions use. Trace events record it under the metadata key `api`. */
  readonly completionApi?: CompletionApi;
  /** Capabilities for opt-in completion recovery, when implemented. */
  readonly recoveryCapabilities?: CompletionRecoveryCapabilities;
  /**
   * Generate a completion from the LLM
   */
  generate(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: ToolDescriptor[]
  ): Promise<Result<GatewayResponse, Error>>;

  /**
   * Generate a streaming completion from the LLM.
   *
   * Maintained gateways attach client timing to terminal chunk evidence and error.evidence.
   * First-token timing includes thinking and tool-argument fragments, without changing delivery.
   */
  generateStream(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: ToolDescriptor[]
  ): AsyncGenerator<Result<StreamChunk, Error>>;

  /**
   * Stream one completion as content events ending in exactly one terminal event.
   * Maintained gateways include client timing in terminal metadata and error.evidence.
   *
   * Optional: gateways that do not implement it cause `LlmBroker.generateStreamEvents` to fail
   * with `stream_events_unsupported` before any request. Implementations send one HTTP request,
   * supply no tools, and cancel the request when the consumer stops iterating or `signal` aborts.
   */
  generateStreamEvents?(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    signal?: AbortSignal
  ): AsyncGenerator<LlmStreamEvent>;

  /**
   * Query advertised context metadata without changing later completion requests.
   * Ok(null) means not advertised; Err covers HTTP, transport and malformed responses.
   * Optional for existing custom gateways; use the getModelContextWindow helper for fallback.
   */
  getModelContextWindow?(model: string): Promise<Result<ModelContextWindow | null, Error>>;

  /**
   * List available models
   */
  listModels(): Promise<Result<string[], Error>>;

  /**
   * Calculate embeddings for the given text
   */
  calculateEmbeddings(text: string, model?: string): Promise<Result<number[], Error>>;
}
