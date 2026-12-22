/**
 * Converts a simple glob to the source of a regular expression.
 *
 * `*` stands for any text, also across folders, and `?` for one character. Every other
 * character stands for itself. The expression is not anchored: it matches a part of a path.
 */
export function globToRegexSource(glob: string): string {
  return glob
    .replace(/[\\^$.|+()[\]{}]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
}
