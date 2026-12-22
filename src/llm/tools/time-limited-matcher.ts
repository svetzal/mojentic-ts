import { type Context, createContext, Script } from 'node:vm';
import { TimeoutError } from '../../error';

const testAll = new Script('texts.map((text) => regex.test(text))');

/**
 * Tests texts against a regular expression, with one time limit for all of its work.
 *
 * Some patterns take a time that grows exponentially with the text. JavaScript cannot stop
 * a match from the same thread, but `node:vm` can: its timeout interrupts V8 in the middle
 * of a match. The context only lends its timeout. It is not a security boundary, and no
 * untrusted code runs in it.
 *
 * The limit counts the time in `test`, not the time between calls.
 */
export class TimeLimitedMatcher {
  private readonly context: Context;
  private remainingMs: number;

  /**
   * @param pattern - The regular expression, in JavaScript syntax
   * @param limitMs - The limit for all calls of `test` together, a positive whole number
   * @param now - A clock in milliseconds
   * @throws {SyntaxError} If the pattern is not a valid regular expression
   */
  constructor(
    pattern: string,
    private readonly limitMs: number,
    private readonly now: () => number = () => performance.now()
  ) {
    assertTimeLimit(limitMs);
    this.remainingMs = limitMs;
    // biome-ignore lint/plugin/nonLiteralRegExp: The pattern can be untrusted. It runs only in `test`, under the time limit
    this.context = createContext({ regex: new RegExp(pattern), texts: [] });
  }

  /**
   * Tells for each text if the pattern matches a part of it.
   *
   * @throws {TimeoutError} If the limit passes
   */
  test(texts: readonly string[]): boolean[] {
    if (this.remainingMs <= 0) throw this.timeoutError();

    const start = this.now();
    this.context.texts = texts;
    try {
      return testAll.runInContext(this.context, { timeout: Math.ceil(this.remainingMs) });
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
