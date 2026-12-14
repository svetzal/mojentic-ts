/**
 * Reasoning controls for OpenAI. A control is sent by its native name or refused before dispatch.
 */

import { ValidationError } from '../../error';
import { CompletionConfig, LlmMessage, ReasoningEffort } from '../models';

/** The native OpenAI name of a reasoning effort. */
export function toOpenAIEffort(effort: ReasoningEffort): string {
  return effort === 'disabled' ? 'none' : effort;
}

/** The first control or message that OpenAI cannot express, or undefined. */
export function openAIReasoningError(
  messages: readonly LlmMessage[],
  config?: CompletionConfig
): ValidationError | undefined {
  if (config?.retainReasoning) {
    return new ValidationError(
      'OpenAI Chat Completions does not support retainReasoning',
      'retainReasoning'
    );
  }
  if (config?.reasoningEffort === 'enabled') {
    return new ValidationError(
      'OpenAI has no native equivalent of reasoningEffort "enabled"; select a named level',
      'reasoningEffort'
    );
  }
  if (config?.reasoningProfile) {
    return new ValidationError('OpenAI does not support reasoningProfile', 'reasoningProfile');
  }
  if (messages.some((message) => message.thinking !== undefined)) {
    return new ValidationError('OpenAI does not accept thinking text in messages', 'thinking');
  }
  return undefined;
}
