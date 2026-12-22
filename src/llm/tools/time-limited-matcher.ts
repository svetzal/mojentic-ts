import { TimeoutError } from '../../error';
import { MatchEngineGateway } from './match-engine-gateway';

/**
 * Tests texts against a regular expression, with one time limit for all of its work.
 *
 * Some patterns take a time that grows exponentially with the text. The engine stops a match
 * that is in progress when the time that is left has passed.
 *
 * The limit counts the time in `test`, not the time between calls.
 */
export class TimeLimitedMatcher {
  private readonly regex: RegExp;
  private remainingMs: number;

  /**
   * @param pattern - The regular expression, in JavaScript syntax
   * @param limitMs - The limit for all calls of `test` together, a positive whole number
   * @param now - A clock in milliseconds
   * @param engine - Runs the matching
   * @throws {SyntaxError} If the pattern is not a valid regular expression
   */
  constructor(
    pattern: string,
    private readonly limitMs: number,
    private readonly now: () => number = () => performance.now(),
    private readonly engine: MatchEngineGateway = new MatchEngineGateway()
  ) {
    assertTimeLimit(limitMs);
    this.remainingMs = limitMs;
    // biome-ignore lint/plugin/nonLiteralRegExp: The pattern can be untrusted. It runs only in `test`, under the time limit
    this.regex = new RegExp(pattern);
  }

  /**
   * Tells for each text if the pattern matches a part of it.
   *
   * @throws {TimeoutError} If the limit passes
   */
  test(texts: readonly string[]): boolean[] {
    if (this.remainingMs <= 0) throw this.timeoutError();

    const start = this.now();
    try {
      return this.engine.run(this.regex, texts, Math.ceil(this.remainingMs));
    } catch (error: unknown) {
      if (isScriptTimeout(error)) throw this.timeoutError();
      throw error;
    } finally {
      this.remainingMs -= this.now() - start;
    }
  }

  private timeoutError(): TimeoutError {
    return new TimeoutError(
      `Pattern matching took longer than ${this.limitMs} ms and was stopped. Use a simpler pattern.`
    );
  }
}

/** @throws {RangeError} If the limit is not a positive whole number */
export function assertTimeLimit(limitMs: number): void {
  if (!Number.isSafeInteger(limitMs) || limitMs <= 0) {
    throw new RangeError(`The time limit must be a positive whole number of ms, not ${limitMs}`);
  }
}

function isScriptTimeout(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
}
