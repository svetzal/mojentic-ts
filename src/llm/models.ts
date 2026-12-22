/**
 * Core data models for LLM interactions
 */

import type { NativeItems } from './native-items';

/**
 * Role of a message in a conversation
 */
export enum MessageRole {
  System = 'system',
  User = 'user',
  Assistant = 'assistant',
  Tool = 'tool',
}

/**
 * Content item in a message (text or image)
 */
export interface ContentItem {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: {
    url: string;
  };
}

/**
 * Tool call request from the LLM
 */
export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string; // JSON string
  };
}

/**
 * Message in a conversation with an LLM
 */
export interface LlmMessage {
  /** Native assistant reasoning, separate from visible content and tool results. */
  thinking?: string;
  /**
   * The provider's own items for this assistant message. The gateway that wrote them sends them in
   * place of `content` and `tool_calls`, so remove them when you edit either field.
   */
  nativeItems?: NativeItems;
  role: MessageRole;
  content: string | ContentItem[];
  name?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

/**
 * Helper functions for creating messages
 */
// biome-ignore lint/complexity/noStaticOnlyClass: Message.system() and its siblings are public API
export class Message {
  static system(content: string): LlmMessage {
    return {
      role: MessageRole.System,
      content,
    };
  }

  static user(content: string): LlmMessage {
    return {
      role: MessageRole.User,
      content,
    };
  }

  static assistant(content: string, toolCalls?: ToolCall[], thinking?: string): LlmMessage {
    return {
      role: MessageRole.Assistant,
      content,
      tool_calls: toolCalls,
      ...(thinking !== undefined ? { thinking } : {}),
    };
  }

  static tool(content: string, toolCallId: string, name: string): LlmMessage {
    return {
      role: MessageRole.Tool,
      content,
      tool_call_id: toolCallId,
      name,
    };
  }
}

/**
 * Native reasoning control. Boolean enablement and named levels are distinct;
 * omission leaves provider/model defaults unknown.
 */
export type ReasoningEffort = 'disabled' | 'enabled' | 'low' | 'medium' | 'high' | 'xhigh';

/**
 * Configuration for LLM completion requests
 */
export interface CompletionConfig {
  /**
   * Retain completed native tool-turn reasoning in the caller's message array, even after later failure.
   * Defaults off. Selected profiles validate history support. OpenAI's Responses API accepts it, and
   * its Chat Completions API rejects true before dispatch. The native items of a Responses tool loop
   * are always returned to the API, whatever this setting is.
   */
  retainReasoning?: boolean;
  /** Opt-in recovery for a single completion (including streaming). Omit for legacy behavior. */
  recovery?: import('./recovery').RecoveryOptions;
  /** Sampling temperature. Omit to use provider/model settings; explicit values may be adapted by the model registry. */
  temperature?: number;
  /** Output token limit. Omit to use provider/model limits; no library fallback is sent. */
  maxTokens?: number;
  topP?: number;
  topK?: number;
  /** Ollama context size. Omit to use model/server settings; other maintained gateways do not send it. */
  numCtx?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  stop?: string[];
  stream?: boolean;
  responseFormat?: {
    type: 'json_object' | 'text';
    schema?: Record<string, unknown>;
  };
  /**
   * Native reasoning control. Ollama uses boolean think for disabled/enabled and exact named levels;
   * oMLX uses enable_thinking for booleans and reasoning_effort for names. Omit for provider defaults.
   * OpenAI sends "none" for disabled and the same name for low/medium/high/xhigh, for every model.
   * It has no plain "enabled", so enabled fails with ValidationError before dispatch.
   */
  reasoningEffort?: ReasoningEffort;
  /** Explicit model capabilities; never inferred from the model name or sent on the wire. */
  reasoningProfile?: import('./reasoning-profile').ReasoningProfile;
  /** Maximum recursive tool iterations (default: 10); null allows unlimited execution. */
  maxToolIterations?: number | null;
}

/**
 * Why the provider stopped generating.
 *
 * The named values are the common OpenAI-compatible reasons. Providers may report others
 * (for example Ollama's `load`), which pass through unchanged.
 */
export type FinishReason =
  'stop' | 'length' | 'tool_calls' | 'content_filter' | 'refusal' | (string & {});

/**
 * Token usage as reported by the provider. Never estimated.
 */
export interface CompletionUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/**
 * Response from an LLM gateway
 */
export interface GatewayResponse {
  /** Visible text, or null when the provider returned no message. */
  content: string | null;
  toolCalls?: ToolCall[];
  finishReason?: FinishReason;
  usage?: CompletionUsage;
  /** Model name the provider reported, which can differ from the requested model. */
  model?: string;
  thinking?: string;
  /** The provider's own output items. Copy them to the assistant message that you keep. */
  nativeItems?: NativeItems;
  /** Other provider-reported response fields, such as response ids or timings. */
  metadata?: Record<string, unknown>;
}

/**
 * Stream chunk from an LLM gateway
 */
export interface StreamChunk {
  /** Recovery or native retention exposes reasoning; recovery also reports partial calls without executing them. */
  reasoning?: string;
  toolCallFragments?: readonly unknown[];
  frameIndex?: number;
  /** Terminal evidence includes monotonic client timing alongside provider metrics. */
  evidence?: import('./stream-events').CompletionEvidence;
  content?: string;
  toolCalls?: ToolCall[];
  /** The provider's own output items, on the terminal chunk only. */
  nativeItems?: NativeItems;
  finishReason?: FinishReason;
  done: boolean;
}
