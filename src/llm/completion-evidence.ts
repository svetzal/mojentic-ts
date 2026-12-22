/** Evidence and errors for a completion that the provider has ended. */

import type { GatewayResponse } from './models';
import { type CompletionEvidence, StreamEventError } from './stream-events';

/** The evidence in a complete gateway response. */
export function completionEvidenceOf(response: GatewayResponse): CompletionEvidence {
  return {
    finishReason: response.finishReason ?? null,
    usage: response.usage ?? null,
    providerModel: response.model ?? null,
    metadata: response.metadata ?? null,
  };
}

/** A response that the provider ended for a reason other than success, such as a refusal. */
export function incompleteCompletion(evidence: CompletionEvidence): StreamEventError {
  return new StreamEventError(
    'incomplete_completion',
    `Completion ended with finish reason ${evidence.finishReason ?? '(none reported)'}`,
    { evidence }
  );
}
