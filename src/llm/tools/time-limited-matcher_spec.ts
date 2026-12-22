import { TimeoutError } from '../../error';
import { TimeLimitedMatcher } from './time-limited-matcher';

/** A clock that gives each time in turn. */
function clock(...times: number[]): () => number {
  const remaining = [...times];
  return () => remaining.shift() ?? Number.NaN;
}

describe('TimeLimitedMatcher', () => {
  // The number of steps doubles with each letter, so no computer finishes this match.
  const endless = { pattern: '^(a+)+$', text: `${'a'.repeat(60)}!` };

  it('should tell for each text if it matches', () => {
    const matcher = new TimeLimitedMatcher('b+', 1000);

    expect(matcher.test(['abc', 'xyz', 'b'])).toEqual([true, false, true]);
  });

  it('should give an empty result for no texts', () => {
    expect(new TimeLimitedMatcher('a', 1000).test([])).toEqual([]);
  });

  it('should stop a match that is in progress when the limit passes', () => {
    const matcher = new TimeLimitedMatcher(endless.pattern, 20);

    expect(() => matcher.test([endless.text])).toThrow(TimeoutError);
  });

  it('should tell the limit in the error', () => {
    const matcher = new TimeLimitedMatcher(endless.pattern, 20);

    expect(() => matcher.test([endless.text])).toThrow(
      'Pattern matching took longer than 20 ms and was stopped. Use a simpler pattern.'
    );
  });

  it('should refuse more work when earlier calls used the whole limit', () => {
    const matcher = new TimeLimitedMatcher('a', 1000, clock(0, 600, 600, 1000));
    matcher.test(['a']);
    matcher.test(['a']);

    expect(() => matcher.test(['a'])).toThrow(TimeoutError);
  });

  it('should not count the time between calls', () => {
    const matcher = new TimeLimitedMatcher('a', 1000, clock(0, 10, 5000, 5010));
    matcher.test(['a']);

    expect(matcher.test(['a'])).toEqual([true]);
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
