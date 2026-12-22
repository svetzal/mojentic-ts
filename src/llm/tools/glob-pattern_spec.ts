import { globToRegexSource } from './glob-pattern';

describe('globToRegexSource', () => {
  const matches = (glob: string, text: string) => new RegExp(globToRegexSource(glob)).test(text);

  it('should let * stand for any text, also across folders', () => {
    expect(matches('src/*.ts', 'src/a/b.ts')).toBe(true);
  });

  it('should let ? stand for one character', () => {
    expect(matches('file?.txt', 'file.txt')).toBe(false);
  });

  it('should match a part of the path', () => {
    expect(matches('b', 'abc')).toBe(true);
  });

  it.each([...'\\^$.|+()[]{}'])('should give %s no special meaning', (character) => {
    expect(matches(`a${character}b`, `a${character}b`)).toBe(true);
  });

  it.each([
    ['a|b', 'a'],
    ['a+b', 'aab'],
    ['[ab]', 'a'],
    ['(a)', 'a'],
    ['a{2}', 'aa'],
    ['^a', 'a'],
    ['a$', 'a'],
    ['a.b', 'axb'],
    ['\\w', 'a'],
  ])('should not treat %s as a regular expression', (glob, text) => {
    expect(matches(glob, text)).toBe(false);
  });
});
