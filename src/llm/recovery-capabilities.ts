/** Documentation-backed facilities for recovery on one completion endpoint. */
export type RecoveryCapabilityStatus = 'supported' | 'unsupported' | 'unknown';

/** The five facilities required by the October 12 recovery amendment. */
export type RecoveryCapability =
  | 'clientAbort'
  | 'requestCancellation'
  | 'requestStatus'
  | 'idempotency'
  | 'exactAttemptTermination';

/** Inspection evidence, not confirmation that a remote attempt stopped. */
export interface RecoveryCapabilityEvidence {
  readonly endpoint: string;
  readonly documentation: string;
  readonly inspectedOn: string;
  readonly basis: string;
}

/** Capability values and endpoint-specific evidence exposed by a recovery adapter. */
export interface CompletionRecoveryCapabilities {
  readonly clientAbort: RecoveryCapabilityStatus;
  readonly requestCancellation: RecoveryCapabilityStatus;
  readonly requestStatus: RecoveryCapabilityStatus;
  readonly idempotency: RecoveryCapabilityStatus;
  readonly exactAttemptTermination: RecoveryCapabilityStatus;
  readonly evidence: Readonly<Record<RecoveryCapability, RecoveryCapabilityEvidence>>;
  /** Legacy informational field; never proof of exact-attempt termination. */
  readonly remoteTerminationEvidence: 'none';
  readonly streamingRecovery: RecoveryCapabilityStatus;
}

function capabilities(endpoint: string, documentation: string): CompletionRecoveryCapabilities {
  const evidence = (basis: string): RecoveryCapabilityEvidence =>
    Object.freeze({ endpoint, documentation, inspectedOn: '2026-10-17', basis });
  return Object.freeze({
    clientAbort: 'unknown',
    requestCancellation: 'unsupported',
    requestStatus: 'unsupported',
    idempotency: 'unsupported',
    exactAttemptTermination: 'unknown',
    remoteTerminationEvidence: 'none',
    streamingRecovery: 'supported',
    evidence: Object.freeze({
      clientAbort: evidence(
        'Endpoint documentation does not describe a client abort facility; local HTTP abort alone is not provider evidence.'
      ),
      requestCancellation: evidence(
        'No remote cancellation facility documented for this endpoint.'
      ),
      requestStatus: evidence('No in-flight request status facility documented for this endpoint.'),
      idempotency: evidence('No idempotency facility documented for this endpoint.'),
      exactAttemptTermination: evidence(
        'No evidence that this exact attempt has terminated remotely.'
      ),
    }),
  });
}

const RESPONSES_DOCUMENTATION = 'https://developers.openai.com/api/';

function responsesEvidence(page: string, basis: string): RecoveryCapabilityEvidence {
  return Object.freeze({
    endpoint: '/v1/responses',
    documentation: `${RESPONSES_DOCUMENTATION}${page}`,
    inspectedOn: '2026-12-14',
    basis,
  });
}

/** Read from the Responses documentation, for the stateless requests that the gateway sends. */
const openaiResponses: CompletionRecoveryCapabilities = Object.freeze({
  clientAbort: 'supported',
  requestCancellation: 'unsupported',
  requestStatus: 'unsupported',
  idempotency: 'unsupported',
  exactAttemptTermination: 'unknown',
  remoteTerminationEvidence: 'none',
  streamingRecovery: 'supported',
  evidence: Object.freeze({
    clientAbort: responsesEvidence(
      'docs/guides/background',
      'The background guide says to close the connection to cancel a synchronous response, which is the only kind the gateway creates. It does not say when inference stops.'
    ),
    requestCancellation: responsesEvidence(
      'reference/resources/responses/methods/cancel',
      'The cancel operation accepts only responses created with background set to true. The gateway never sets it.'
    ),
    requestStatus: responsesEvidence(
      'reference/resources/responses/methods/retrieve',
      'Retrieval needs the ID of a stored or background response. The gateway sends store: false without background, so a request with an unknown outcome has nothing to retrieve.'
    ),
    idempotency: responsesEvidence(
      'reference/resources/responses/methods/create',
      'The create reference describes no idempotency key or other facility for replaying this POST.'
    ),
    exactAttemptTermination: responsesEvidence(
      'reference/resources/responses/methods/create',
      'The documentation does not prove termination of one exact wire attempt. Closing the connection is not that evidence.'
    ),
  }),
});

/** Maintained completion endpoints; custom hosts can have different facilities. */
export const providerRecoveryCapabilities = Object.freeze({
  openaiResponses,
  /** OpenAI Chat Completions. */
  openai: capabilities(
    '/v1/chat/completions',
    'https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create'
  ),
  ollama: capabilities('/api/chat', 'https://docs.ollama.com/api/chat'),
  omlx: capabilities(
    '/v1/chat/completions',
    'https://github.com/jundot/omlx/blob/main/README.md#api-compatibility'
  ),
});
