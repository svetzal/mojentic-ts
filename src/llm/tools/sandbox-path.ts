import * as fs from 'node:fs';
import * as path from 'node:path';

/** Tells if an absolute, normalized path is a directory or something below it. */
export function isWithin(directory: string, target: string): boolean {
  return target === directory || target.startsWith(path.join(directory, path.sep));
}

/**
 * Follows every symbolic link in an absolute path and gives the location it leads to.
 *
 * The location does not have to exist. For a new file, or for a link whose target is
 * missing, the result is the place that a write would create.
 */
export function resolveRealPath(absolutePath: string): string {
  try {
    // Only finds where the path leads, so that the caller can refuse it. Opens nothing.
    return fs.realpathSync.native(absolutePath);
  } catch (error: unknown) {
    if (!isMissing(error)) throw error;
  }

  const parent = path.dirname(absolutePath);
  const name = path.basename(absolutePath);
  if (name === '..' || parent === absolutePath) {
    throw new Error(`Path ${absolutePath} does not exist`);
  }

  const realParent = resolveRealPath(parent);
  const location = path.join(realParent, name);
  const target = readLinkTarget(location);
  if (target === undefined) return location;

  // Not path.join: it would drop a `link/..` pair before the link is followed.
  return resolveRealPath(path.isAbsolute(target) ? target : `${realParent}${path.sep}${target}`);
}

function readLinkTarget(location: string): string | undefined {
  try {
    // biome-ignore lint/plugin/nonLiteralFsPath: Reads the link itself and does not follow it
    return fs.lstatSync(location).isSymbolicLink() ? fs.readlinkSync(location) : undefined;
  } catch (error: unknown) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
