import { TimeoutError } from '../../error';
import type { MatchEngineGateway } from './match-engine-gateway';
import { TimeLimitedMatcher } from './time-limited-matcher';

/** A matcher on a clock that only the engine moves, by the given time for each run. */
function scriptedMatcher(limitMs: number, ...runTimes: number[]) {
  let time = 0;
  const durations = [...runTimes];
  const run = jest.fn((regex: RegExp, texts: readonly string[], _timeoutMs: number) => {
    time += durations.shift() ?? 0;
    return texts.map((text) => regex.test(text));
  });
  const matcher = new TimeLimitedMatcher('b+', limitMs, () => time, { run });
  const pass = (ms: number) => {
    time += ms;
  };
  return { matcher, run, pass };
}

function failingEngine(error: Error): MatchEngineGateway {
  return {
    run: () => {
      throw error;
    },
  };
}

describe('TimeLimitedMatcher', () => {
  const engineTimeout = Object.assign(new Error('Script execution timed out'), {
    code: 'ERR_SCRIPT_EXECUTION_TIMEOUT',
  });

  it('should tell for each text if it matches', () => {
    const { matcher } = scriptedMatcher(1000);

    expect(matcher.test(['abc', 'xyz', 'b'])).toEqual([true, false, true]);
  });

  it('should give an empty result for no texts', () => {
    expect(scriptedMatcher(1000).matcher.test([])).toEqual([]);
  });

  it('should turn a timeout of the engine into a TimeoutError', () => {
    const matcher = new TimeLimitedMatcher('a', 20, () => 0, failingEngine(engineTimeout));

    expect(() => matcher.test(['a'])).toThrow(
      new TimeoutError(
        'Pattern matching took longer than 20 ms and was stopped. Use a simpler pattern.'
      )
    );
  });

  it('should pass on any other error of the engine', () => {
    const failure = new Error('Regular expression too large');
    const matcher = new TimeLimitedMatcher('a', 20, () => 0, failingEngine(failure));

    expect(() => matcher.test(['a'])).toThrow(failure);
  });

  it('should give each run only the time that is left, in whole milliseconds', () => {
    const { matcher, run } = scriptedMatcher(1000, 600.5, 100);
    matcher.test(['a']);
    matcher.test(['a']);
    matcher.test(['a']);

    expect(run.mock.calls.map((call) => call[2])).toEqual([1000, 400, 300]);
  });

  it('should refuse more work when earlier runs used the whole limit', () => {
    const { matcher } = scriptedMatcher(1000, 600, 400);
    matcher.test(['a']);
    matcher.test(['a']);

    expect(() => matcher.test(['a'])).toThrow(TimeoutError);
  });

  it('should not count the time between runs', () => {
    const { matcher, run, pass } = scriptedMatcher(1000, 10);
    matcher.test(['a']);
    pass(5000);
    matcher.test(['a']);

    expect(run.mock.calls.map((call) => call[2])).toEqual([1000, 990]);
  });

  it('should throw a SyntaxError for an invalid pattern', () => {
    expect(() => new TimeLimitedMatcher('(', 1000)).toThrow(SyntaxError);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'should refuse %p as the limit',
    (limit) => {
      expect(() => new TimeLimitedMatcher('a', limit)).toThrow(RangeError);
    }
  );
});
