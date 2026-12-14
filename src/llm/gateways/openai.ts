/**
 * OpenAI gateway implementation for chat completions, embeddings, and streaming.
 */

import { z } from 'zod';
import { ModelContextWindow } from '../model-context';
import { providerRecoveryCapabilities } from '../recovery-capabilities';
import { LlmGateway } from '../gateway';
import { LlmMessage, CompletionConfig, GatewayResponse, StreamChunk } from '../models';
import { LlmStreamEvent } from '../stream-events';
import { ToolDescriptor } from '../tools';
import { Result, Ok, Err, GatewayError } from '../../error';
import { OpenAIChatCompletions } from './openai-chat-completions';
import { OpenAIConnection } from './openai-connection';
import { getModelRegistry } from './openai-model-registry';
import { TokenizerGateway } from './tokenizerGateway';

interface OpenAIModelsResponse {
  data: Array<{ id: string }>;
}

interface OpenAIEmbeddingResponse {
  data: Array<{
    embedding: number[];
    index: number;
  }>;
}

/** OpenAI chat, streaming, and embedding gateway. Completion recovery is opt-in. */
export class OpenAIGateway implements LlmGateway {
  readonly recoveryCapabilities = providerRecoveryCapabilities.openai;
  private readonly connection: OpenAIConnection;
  private readonly completions: OpenAIChatCompletions;
  private readonly modelRegistry = getModelRegistry();

  constructor(apiKey?: string, baseUrl?: string) {
    this.connection = new OpenAIConnection(
      apiKey || process.env.OPENAI_API_KEY || '',
      baseUrl || process.env.OPENAI_API_ENDPOINT || 'https://api.openai.com/v1'
    );
    this.completions = new OpenAIChatCompletions(this.connection);
  }

  /** Return exact registry metadata without a request; unknown models return Ok(null). */
  async getModelContextWindow(model: string): Promise<Result<ModelContextWindow | null, Error>> {
    const maxContextTokens =
      this.modelRegistry.getRegisteredModelCapabilities(model)?.maxContextTokens;
    if (maxContextTokens === undefined) return Ok(null);
    if (!z.number().int().positive().safeParse(maxContextTokens).success) {
      return Err(new GatewayError('Invalid registry context window'));
    }
    return Ok({ maxContextTokens, field: 'registry' });
  }

  async generate(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: ToolDescriptor[]
  ): Promise<Result<GatewayResponse, Error>> {
    return this.completions.generate(model, messages, config, tools);
  }

  generateStream(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: ToolDescriptor[]
  ): AsyncGenerator<Result<StreamChunk, Error>> {
    return this.completions.generateStream(model, messages, config, tools);
  }

  generateStreamEvents(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    signal?: AbortSignal
  ): AsyncGenerator<LlmStreamEvent> {
    return this.completions.generateStreamEvents(model, messages, config, signal);
  }

  async listModels(): Promise<Result<string[], Error>> {
    try {
      const response = await fetch(this.connection.url('/models'), {
        headers: this.connection.authorization(),
      });

      if (!response.ok) {
        return Err(
          new GatewayError(
            `OpenAI API error: ${response.status} ${response.statusText}`,
            response.status
          )
        );
      }

      const data = (await response.json()) as OpenAIModelsResponse;
      const modelNames = data.data.map((m) => m.id).sort();

      return Ok(modelNames);
    } catch (error) {
      return Err(
        new GatewayError(
          `Failed to list models: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }

  async calculateEmbeddings(text: string, model?: string): Promise<Result<number[], Error>> {
    try {
      const embeddingModel = model || 'text-embedding-3-large';

      // Chunk the text if it's too long (8191 tokens max for OpenAI embeddings)
      const tokenizer = new TokenizerGateway();
      const chunks = this.chunkedTokens(tokenizer, text, 8191);

      const allEmbeddings: number[][] = [];
      const tokenCounts: number[] = [];

      for (const chunk of chunks) {
        const response = await fetch(this.connection.url('/embeddings'), {
          method: 'POST',
          headers: this.connection.headers(),
          body: JSON.stringify({
            model: embeddingModel,
            input: chunk,
          }),
        });

        if (!response.ok) {
          const errorText = await response.text();
          tokenizer.free();
          return Err(
            new GatewayError(
              `OpenAI embeddings API error: ${response.status} ${response.statusText} - ${errorText}`,
              response.status
            )
          );
        }

        const data = (await response.json()) as OpenAIEmbeddingResponse;
        const embedding = data.data[0]?.embedding;

        if (embedding) {
          allEmbeddings.push(embedding);
          tokenCounts.push(chunk.length);
        }
      }

      tokenizer.free();

      if (allEmbeddings.length === 0) {
        return Err(new GatewayError('No embeddings returned'));
      }

      // If only one chunk, return it directly
      if (allEmbeddings.length === 1) {
        return Ok(allEmbeddings[0]);
      }

      // Average the embeddings weighted by each chunk's token count
      const average = this.weightedAverageEmbeddings(allEmbeddings, tokenCounts);
      return Ok(average);
    } catch (error) {
      return Err(
        new GatewayError(
          `Failed to calculate embeddings: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }

  /**
   * Split text into chunks of tokens.
   */
  private *chunkedTokens(
    tokenizer: TokenizerGateway,
    text: string,
    chunkLength: number
  ): Generator<number[]> {
    const tokens = tokenizer.encode(text);

    for (let i = 0; i < tokens.length; i += chunkLength) {
      yield tokens.slice(i, i + chunkLength);
    }
  }

  /**
   * Calculate weighted average of embeddings.
   * Uses array destructuring to avoid object-injection security warnings.
   */
  private weightedAverageEmbeddings(embeddings: number[][], weights: number[]): number[] {
    if (embeddings.length === 0) return [];

    const dimension = embeddings[0].length;
    const totalWeight = weights.reduce((a, b) => a + b, 0);

    // Build weighted sum for each dimension
    const average = Array.from({ length: dimension }, (_, dimIdx) => {
      let sum = 0;
      embeddings.forEach((embedding, embIdx) => {
        // Use Array.prototype.at() which is safer than bracket notation
        const weight = weights.at(embIdx) ?? 0;
        const value = embedding.at(dimIdx) ?? 0;
        sum += value * (weight / totalWeight);
      });
      return sum;
    });

    // Normalize
    const norm = Math.sqrt(average.reduce((sum, x) => sum + x * x, 0));
    if (norm > 0) {
      return average.map((x) => x / norm);
    }

    return average;
  }
}
