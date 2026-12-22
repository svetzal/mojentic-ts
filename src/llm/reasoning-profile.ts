import { Err, Ok, type Result, ValidationError } from '../error';
import type { CompletionConfig, ReasoningEffort } from './models';

/** Caller-selected model capabilities, independent of provider wire adaptation. */
export interface ReasoningProfile {
  /** Human-readable identity used in validation errors. */
  readonly name: string;
  /** Exact controls accepted by this model. Omission never selects a default. */
  readonly supportedEfforts: readonly ReasoningEffort[];
  /** Whether this model accepts native assistant reasoning history. */
  readonly supportsReasoningHistory: boolean;
}

/** Qwen3.8 capabilities from the native reasoning contract; select explicitly. */
export const QWEN3_8_REASONING_PROFILE: ReasoningProfile = Object.freeze({
  name: 'qwen3.8',
  supportedEfforts: Object.freeze(['disabled', 'low', 'medium', 'xhigh'] as const),
  supportsReasoningHistory: true,
});

/** Validate explicit effort and opt-in history. Unsupported controls return a ValidationError. */
export function validateReasoningProfile(
  profile: ReasoningProfile,
  effort?: ReasoningEffort,
  retainReasoning?: boolean
): Result<void, ValidationError> {
  if (effort !== undefined && !profile.supportedEfforts.includes(effort)) {
    return Err(
      new ValidationError(
        `Reasoning effort "${effort}" is unsupported by profile ${profile.name}; supported: ${profile.supportedEfforts.join(', ')}`,
        'reasoningEffort'
      )
    );
  }
  if (retainReasoning && !profile.supportsReasoningHistory) {
    return Err(
      new ValidationError(
        `Reasoning history is unsupported by profile ${profile.name}`,
        'retainReasoning'
      )
    );
  }
  return Ok(undefined);
}

/** Shared pre-dispatch validation; no profile leaves existing behavior intact. */
export function reasoningProfileError(config?: CompletionConfig): ValidationError | undefined {
  if (!config?.reasoningProfile) return undefined;
  const result = validateReasoningProfile(
    config.reasoningProfile,
    config.reasoningEffort,
    config.retainReasoning
  );
  return result.ok ? undefined : result.error;
}
