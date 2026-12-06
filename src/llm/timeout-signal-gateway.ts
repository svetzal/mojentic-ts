/** Deadline signals for provider requests: the one place a request timeout uses the real timer. */
export class TimeoutSignalGateway {
  /** Return a signal that aborts with a `TimeoutError` after `milliseconds`. */
  after(milliseconds: number): AbortSignal {
    return AbortSignal.timeout(milliseconds);
  }
}
