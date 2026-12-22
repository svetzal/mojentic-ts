/**
 * ChatSession - Manages conversational state with automatic context window management
 */

import type { LlmBroker } from './broker';
import { type CompletionConfig, type LlmMessage, MessageRole } from './models';
import { withoutNativeItems } from './native-items';
import type { LlmTool } from './tools';
import type { Tokenizer } from './gateways/tokenizer';
import { TokenizerGateway } from './gateways/tokenizerGateway';
import type { RecoveryOptions } from './recovery';
import { isOk } from '../error';

/**
 * Message with token count for efficient context management
 */
interface SizedLlmMessage extends LlmMessage {
  tokenLength: number;
}

/**
 * Configuration options for ChatSession
 */
export interface ChatSessionConfig {
  systemPrompt?: string;
  tools?: LlmTool[];
  maxContext?: number;
  tokenizerGateway?: Tokenizer;
  /** Sampling temperature. When omitted, the provider uses its own default. */
  temperature?: number;
  /**
   * Keep each whole turn across later user turns: the model's reasoning, its tool calls and the
   * tool results. Defaults to false, which keeps the text of each answer only. A provider can
   * discard the reasoning after an earlier message is trimmed.
   */
  retainReasoning?: boolean;
}

/**
 * Manages the state of a conversation with an LLM, automatically handling
 * context window limits by removing older messages when needed.
 *
 * @example
 * ```typescript
 * const broker = new LlmBroker('qwen3:32b', new OllamaGateway());
 * const session = new ChatSession(broker, {
 *   systemPrompt: 'You are a helpful coding assistant.',
 *   tools: [new DateResolverTool()],
 *   maxContext: 8192
 * });
 *
 * const response = await session.send('What is TypeScript?');
 * console.log(response);
 * ```
 */
export class ChatSession {
  private messages: SizedLlmMessage[] = [];
  private readonly llm: LlmBroker;
  private readonly systemPrompt: string;
  private readonly tools?: LlmTool[];
  private readonly maxContext: number;
  private readonly temperature?: number;
  private readonly retainReasoning: boolean;
  private readonly tokenizerGateway: Tokenizer;

  /**
   * Create a new ChatSession instance.
   *
   * @param llm - The LLM broker to use for generating responses
   * @param config - Optional configuration options
   */
  constructor(llm: LlmBroker, config: ChatSessionConfig = {}) {
    this.llm = llm;
    this.systemPrompt = config.systemPrompt || 'You are a helpful assistant.';
    this.tools = config.tools;
    this.maxContext = config.maxContext || 32768;
    this.temperature = config.temperature;
    this.retainReasoning = config.retainReasoning ?? false;
    this.tokenizerGateway = config.tokenizerGateway || new TokenizerGateway();

    // Initialize with system prompt
    this.insertMessage({
      role: MessageRole.System,
      content: this.systemPrompt,
    });
  }

  /**
   * Send a query to the LLM and return the response.
   * Also records the query and response in the ongoing chat session.
   *
   * @param query - The query to send to the LLM
   * @param recovery - Opt-in non-streaming policy; completed tool history survives failure.
   * @returns The response from the LLM
   * @throws RecoveryPolicyError when the opt-in policy is invalid; no completion is sent.
   * @throws RecoveryError when an enabled completion fails; retains structured attempt history.
   *
   * @example
   * ```typescript
   * const response = await session.send('Hello, how are you?');
   * console.log(response);
   * ```
   */
  async send(query: string, recovery?: RecoveryOptions): Promise<string> {
    // Add user message
    this.insertMessage({
      role: MessageRole.User,
      content: query,
    });

    let answer: LlmMessage | undefined;
    try {
      const result = await this.llm.generate(
        this.messages as LlmMessage[],
        this.tools,
        this.completionConfig(recovery),
        undefined,
        (message) => {
          answer = message;
        }
      );

      // Recovery preserves tool history even when the final completion fails.
      if (recovery || this.retainReasoning) this.ensureAllMessagesAreSized();
      if (!result.ok) {
        throw result.error;
      }
      this.ensureAllMessagesAreSized();
      this.insertAnswer(result.value, answer);
      return result.value;
    } finally {
      this.forgetReasoning();
    }
  }

  /**
   * Send a query to the LLM and yield response chunks as they arrive.
   * Records the query and full assembled response in the ongoing chat session
   * after the stream is consumed.
   *
   * @param query - The query to send to the LLM
   * @param recovery - Opt-in streaming recovery for each completion in the tool loop.
   * Completed tool history survives failure; incomplete assistant text is not recorded.
   * History sizing retains its existing timing: only after successful stream consumption.
   * @throws RecoveryPolicyError when the opt-in policy is invalid; no completion is sent.
   * @throws RecoveryError when an enabled completion fails, retaining typed attempt evidence.
   * @throws RecoveryPolicyError for an invalid recovery policy.
   * @throws RecoveryError with inspectable capture or typed length evidence on recovery failure.
   * @yields Content chunks from the LLM response as they arrive
   *
   * @example
   * ```typescript
   * for await (const chunk of session.sendStream('Tell me a story')) {
   *   process.stdout.write(chunk);
   * }
   * ```
   */
  async *sendStream(query: string, recovery?: RecoveryOptions): AsyncGenerator<string> {
    this.insertMessage({
      role: MessageRole.User,
      content: query,
    });

    const accumulated: string[] = [];
    let answer: LlmMessage | undefined;
    try {
      for await (const result of this.llm.generateStream(
        this.messages as LlmMessage[],
        this.completionConfig(recovery),
        this.tools,
        undefined,
        (message) => {
          answer = message;
        }
      )) {
        if (!isOk(result)) {
          throw result.error;
        }
        accumulated.push(result.value);
        yield result.value;
      }

      this.ensureAllMessagesAreSized();
      this.insertAnswer(accumulated.join(''), answer);
    } finally {
      this.forgetReasoning();
    }
  }

  private completionConfig(recovery?: RecoveryOptions): CompletionConfig {
    return {
      temperature: this.temperature,
      recovery,
      ...(this.retainReasoning && { retainReasoning: true }),
    };
  }

  /** Record the answer: the provider's whole message when reasoning is kept, or its text only. */
  private insertAnswer(text: string, answer?: LlmMessage): void {
    this.insertMessage(
      this.retainReasoning && answer ? answer : { role: MessageRole.Assistant, content: text }
    );
  }

  /** Recovery leaves the messages of a tool loop in the history, with their native items. */
  private forgetReasoning(): void {
    if (!this.retainReasoning) this.messages = this.messages.map(withoutNativeItems);
  }

  /**
   * Get the current message history.
   *
   * @returns Array of messages in the session
   */
  getMessages(): LlmMessage[] {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    return this.messages.map(({ tokenLength, ...msg }) => msg);
  }

  /**
   * Clear all messages except the system prompt.
   */
  clear(): void {
    const systemMessage = this.messages[0];
    this.messages = [systemMessage];
  }

  /**
   * Insert a message into the chat session.
   * If the total token count exceeds maxContext, older messages are removed.
   *
   * @param message - The message to add
   */
  private insertMessage(message: LlmMessage): void {
    const sizedMessage = this.buildSizedMessage(message);
    this.messages.push(sizedMessage);

    // Remove old messages if we exceed context limit
    let totalLength = this.messages.reduce((sum, msg) => sum + msg.tokenLength, 0);

    while (totalLength > this.maxContext && this.messages.length > 1) {
      // Remove the second message (keep system prompt at index 0)
      const removed = this.messages.splice(1, this.leadingExchangeLength());
      totalLength -= removed.reduce((sum, msg) => sum + msg.tokenLength, 0);
    }
  }

  /** The oldest message and the tool results that answer it, which providers reject alone. */
  private leadingExchangeLength(): number {
    const next = this.messages.slice(2).findIndex((msg) => msg.role !== MessageRole.Tool);
    return next === -1 ? this.messages.length - 1 : next + 1;
  }

  /**
   * Build a sized message with token count.
   *
   * @param message - The message to size
   * @returns Message with token length
   */
  private buildSizedMessage(message: LlmMessage): SizedLlmMessage {
    // Encrypted reasoning is not text, so its size says nothing about the tokens it uses.
    const calls = (message.tool_calls ?? []).map(
      ({ function: { name, arguments: json } }) => `${name}${json}`
    );
    const content = typeof message.content === 'string' ? message.content : '';
    const text = [content, ...calls].join('');
    return { ...message, tokenLength: text === '' ? 0 : this.tokenizerGateway.encode(text).length };
  }

  /**
   * Ensure all messages in the history have token counts.
   * This is needed after tool calls which may add messages without sizing.
   */
  private ensureAllMessagesAreSized(): void {
    for (let i = 0; i < this.messages.length; i++) {
      // eslint-disable-next-line security/detect-object-injection -- Safe: bounded numeric array index
      const msg = this.messages[i];
      if (!('tokenLength' in msg) || msg.tokenLength === undefined) {
        // eslint-disable-next-line security/detect-object-injection -- Safe: bounded numeric array index
        this.messages[i] = this.buildSizedMessage(msg as LlmMessage);
      }
    }
  }

  /**
   * Clean up resources when done with the session.
   */
  dispose(): void {
    this.tokenizerGateway.free();
  }
}
