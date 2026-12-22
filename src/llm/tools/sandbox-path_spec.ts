import * as path from 'node:path';
import { isWithin } from './sandbox-path';

describe('isWithin', () => {
  const base = path.resolve('/sandbox');

  it('should accept the directory itself', () => {
    expect(isWithin(base, base)).toBe(true);
  });

  it('should accept a path below the directory', () => {
    expect(isWithin(base, path.join(base, 'a', 'b.txt'))).toBe(true);
  });

  it('should refuse a parent', () => {
    expect(isWithin(base, path.dirname(base))).toBe(false);
  });

  it('should refuse a sibling whose name starts with the name of the directory', () => {
    expect(isWithin(base, `${base}-2`)).toBe(false);
  });

  it('should accept every path when the directory is the filesystem root', () => {
    expect(isWithin(path.parse(base).root, base)).toBe(true);
  });
});
