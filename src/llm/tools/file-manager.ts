import * as fs from 'node:fs';
import * as path from 'node:path';
import { BaseTool } from './tool';
import { type Result, Ok, Err } from '../../error';
import type { ToolArgs, ToolResult, ToolDescriptor } from './tool';
import { globToRegexSource } from './glob-pattern';
import { isWithin, resolveRealPath } from './sandbox-path';
import { assertTimeLimit, TimeLimitedMatcher } from './time-limited-matcher';

const DEFAULT_MATCH_TIMEOUT_MS = 1000;

/** The amount of text that a content search matches in one step, in characters. */
const SEARCH_BATCH_LENGTH = 1_000_000;

/** Options of a {@link FilesystemGateway}. */
export interface FilesystemGatewayOptions {
  /**
   * The longest time that one search can spend on pattern matching, in milliseconds. A
   * search that takes longer throws a `TimeoutError`. A positive whole number, 1000 if absent.
   */
  readonly matchTimeoutMs?: number;
}

/** A file that a recursive walk found. */
interface FoundFile {
  readonly fullPath: string;
  readonly relativePath: string;
  readonly isRegularFile: boolean;
}

/** The text of a file that a content search reads. */
interface FileContent {
  readonly relativePath: string;
  readonly content: string;
}

/** A directory to walk, with the location that it leads to. */
interface WalkDirectory {
  readonly fullPath: string;
  readonly realPath: string;
}

/**
 * A gateway for interacting with the filesystem within a sandboxed base path.
 *
 * Every path is checked twice: as written, and after its symbolic links are followed.
 * A path that leaves the base path in either form is refused. Links that stay inside work.
 * The recursive methods skip links that lead outside, lead nowhere or form a cycle, and
 * visit each directory once.
 *
 * Patterns can come from a model, so each search has a time limit for its matching. See
 * {@link FilesystemGatewayOptions.matchTimeoutMs}.
 *
 * Limits: the check and the use of a path are separate steps. Another process that can
 * change the sandbox can replace a file or directory with a link between them. A hard link
 * to an outside file looks like any other file. Where untrusted processes share the
 * directory, use the isolation of the operating system too.
 */
export class FilesystemGateway {
  private readonly realBasePath: string;
  private readonly matchTimeoutMs: number;

  constructor(
    private basePath: string,
    options: FilesystemGatewayOptions = {}
  ) {
    this.matchTimeoutMs = options.matchTimeoutMs ?? DEFAULT_MATCH_TIMEOUT_MS;
    assertTimeLimit(this.matchTimeoutMs);
    // biome-ignore lint/plugin/nonLiteralFsPath: The application chooses the base path, not the model
    if (!fs.existsSync(basePath) || !fs.statSync(basePath).isDirectory()) {
      throw new Error(`Base path ${basePath} is not a directory`);
    }
    this.basePath = path.normalize(path.resolve(basePath));
    this.realBasePath = resolveRealPath(this.basePath);
  }

  /**
   * Resolves a path relative to the base path and ensures it stays within the sandbox,
   * also after its symbolic links are followed. The path does not have to exist.
   *
   * @returns The absolute path as written, with its links not replaced
   * @throws If the path, or the place that it leads to, is outside the sandbox
   */
  resolvePath(relativePath: string): string {
    const resolved = path.resolve(this.basePath, relativePath);

    if (
      !isWithin(this.basePath, resolved) ||
      !isWithin(this.realBasePath, resolveRealPath(resolved))
    ) {
      throw new Error(`Path ${relativePath} attempts to escape the sandbox`);
    }

    return resolved;
  }

  /**
   * Resolves a file in a directory. The directory and the file must both stay in the sandbox.
   */
  private resolveFile(relativePath: string, fileName: string): string {
    this.resolvePath(relativePath);
    return this.resolvePath(path.join(relativePath || '.', fileName));
  }

  /**
   * Lists files in a directory (non-recursive).
   */
  ls(relativePath: string): string[] {
    const resolvedPath = this.resolvePath(relativePath);
    // biome-ignore lint/plugin/nonLiteralFsPath: resolvePath checks the path and its links against the sandbox
    const entries = fs.readdirSync(resolvedPath);

    return entries.map((entry: string) => {
      const fullPath = path.join(resolvedPath, entry);
      return path.relative(this.basePath, fullPath);
    });
  }

  /**
   * Lists all files recursively in a directory.
   */
  listAllFiles(relativePath: string): string[] {
    return this.walkFiles(relativePath).map((file) => file.relativePath);
  }

  /**
   * Finds all files below a directory. Linked directories come last, so that a file that
   * is also reached without a link has its own path in the result.
   */
  private walkFiles(relativePath: string): FoundFile[] {
    const start = this.resolvePath(relativePath);
    // biome-ignore lint/plugin/nonLiteralFsPath: resolvePath checks the path and its links against the sandbox
    if (!fs.existsSync(start) || !fs.statSync(start).isDirectory()) return [];

    const directories: WalkDirectory[] = [{ fullPath: start, realPath: resolveRealPath(start) }];
    const visited = new Set<string>();
    const files: FoundFile[] = [];

    // The walk adds the linked directories that it finds to the list.
    for (const directory of directories) {
      this.walkDirectory(directory, visited, files, directories);
    }

    return files;
  }

  private walkDirectory(
    { fullPath: directory, realPath }: WalkDirectory,
    visited: Set<string>,
    files: FoundFile[],
    linkedDirectories: WalkDirectory[]
  ): void {
    if (visited.has(realPath)) return;
    visited.add(realPath);

    // biome-ignore lint/plugin/nonLiteralFsPath: walkFiles checks the start, and links are checked before they are added
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      const found = {
        fullPath,
        relativePath: path.relative(this.basePath, fullPath),
      };

      if (entry.isSymbolicLink()) {
        const target = this.followLink(fullPath);
        if (target?.stat.isDirectory()) {
          linkedDirectories.push({ fullPath, realPath: target.realPath });
        } else if (target) {
          files.push({ ...found, isRegularFile: target.stat.isFile() });
        }
      } else if (entry.isDirectory()) {
        const child = { fullPath, realPath: path.join(realPath, entry.name) };
        this.walkDirectory(child, visited, files, linkedDirectories);
      } else {
        files.push({ ...found, isRegularFile: entry.isFile() });
      }
    }
  }

  /** Gives the target of a link, or undefined if it is missing, a cycle or outside. */
  private followLink(link: string): { realPath: string; stat: fs.Stats } | undefined {
    try {
      const realPath = resolveRealPath(link);
      if (!isWithin(this.realBasePath, realPath)) return undefined;
      // biome-ignore lint/plugin/nonLiteralFsPath: The line above checks the target against the sandbox
      return { realPath, stat: fs.statSync(realPath) };
    } catch {
      return undefined;
    }
  }

  /**
   * Finds files whose path matches a glob pattern (simplified implementation).
   *
   * `*` stands for any text and `?` for one character. Every other character stands for
   * itself. The pattern can match a part of the path.
   *
   * @throws {TimeoutError} If the matching passes the time limit
   */
  findFilesByGlob(relativePath: string, pattern: string): string[] {
    const matcher = this.matcherFor(globToRegexSource(pattern));
    const files = this.listAllFiles(relativePath);
    const matches = matcher.test(files);

    return files.filter((_file, index) => matches[index]);
  }

  private matcherFor(pattern: string): TimeLimitedMatcher {
    return new TimeLimitedMatcher(pattern, this.matchTimeoutMs);
  }

  /**
   * Finds files containing text matching a regex pattern.
   *
   * @throws {TimeoutError} If the matching passes the time limit
   */
  findFilesContaining(relativePath: string, pattern: string): string[] {
    const matcher = this.matcherFor(pattern);
    const found: string[] = [];

    for (const batch of this.readInBatches(relativePath)) {
      const matches = matcher.test(batch.map((file) => file.content));
      batch.forEach((file, index) => {
        if (matches[index]) found.push(file.relativePath);
      });
    }

    return found;
  }

  /** Reads files in groups: one step for each small file is slow, and all at once is large. */
  private *readInBatches(relativePath: string): Generator<FileContent[]> {
    let batch: FileContent[] = [];
    let length = 0;

    for (const file of this.walkFiles(relativePath)) {
      const content = file.isRegularFile ? this.readIfPossible(file.fullPath) : undefined;
      if (content === undefined) continue;

      batch.push({ relativePath: file.relativePath, content });
      length += content.length;
      if (length >= SEARCH_BATCH_LENGTH) {
        yield batch;
        batch = [];
        length = 0;
      }
    }

    yield batch;
  }

  private readIfPossible(fullPath: string): string | undefined {
    try {
      // biome-ignore lint/plugin/nonLiteralFsPath: Only for files that walkFiles found, which skips links that lead outside
      return fs.readFileSync(fullPath, 'utf-8');
    } catch {
      // Skip files that can't be read as text
      return undefined;
    }
  }

  /**
   * Finds all lines in a file matching a regex pattern.
   *
   * @throws {TimeoutError} If the matching passes the time limit
   */
  findLinesMatching(
    relativePath: string,
    fileName: string,
    pattern: string
  ): Array<{ line_number: number; content: string }> {
    const filePath = this.resolveFile(relativePath, fileName);
    const matcher = this.matcherFor(pattern);

    // biome-ignore lint/plugin/nonLiteralFsPath: resolveFile checks the file path and its links against the sandbox
    const lines = fs.readFileSync(filePath, 'utf-8').split('\n');
    const matches = matcher.test(lines);

    return lines
      .map((content, index) => ({ line_number: index + 1, content }))
      .filter((_line, index) => matches[index]);
  }

  /**
   * Reads the content of a file.
   */
  read(relativePath: string, fileName: string): string {
    const filePath = this.resolveFile(relativePath, fileName);
    // biome-ignore lint/plugin/nonLiteralFsPath: resolveFile checks the file path and its links against the sandbox
    return fs.readFileSync(filePath, 'utf-8');
  }

  /**
   * Writes content to a file.
   */
  write(relativePath: string, fileName: string, content: string): void {
    const filePath = this.resolveFile(relativePath, fileName);
    // biome-ignore lint/plugin/nonLiteralFsPath: resolveFile checks the file path and its links against the sandbox
    fs.writeFileSync(filePath, content, 'utf-8');
  }
}

/**
 * Tool for listing files in a directory (non-recursive).
 */
export class ListFilesTool extends BaseTool {
  constructor(private fs: FilesystemGateway) {
    super();
  }

  descriptor(): ToolDescriptor {
    return {
      type: 'function',
      function: {
        name: 'list_files',
        description:
          'List files in the specified directory (non-recursive), optionally filtered by extension. Use this when you need to see what files are available in a specific directory without including subdirectories.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                "The path relative to the sandbox root to list files from. For example, '.' for the root directory, 'src' for the src directory, or 'docs/images' for a nested directory.",
            },
            extension: {
              type: 'string',
              description:
                "The file extension to filter by (e.g., '.py', '.txt', '.md'). If not provided, all files will be listed. For example, using '.py' will only list Python files in the directory.",
            },
          },
          additionalProperties: false,
          required: ['path'],
        },
      },
    };
  }

  async run(args: ToolArgs): Promise<Result<ToolResult, Error>> {
    try {
      const relativePath = args.path as string;
      const extension = args.extension as string | undefined;

      let files = this.fs.ls(relativePath);

      if (extension) {
        files = files.filter((f) => f.endsWith(extension));
      }

      return Ok(JSON.stringify(files));
    } catch (error: unknown) {
      return Err(error as Error);
    }
  }
}

/**
 * Tool for reading the entire content of a file.
 */
export class ReadFileTool extends BaseTool {
  constructor(private fs: FilesystemGateway) {
    super();
  }

  descriptor(): ToolDescriptor {
    return {
      type: 'function',
      function: {
        name: 'read_file',
        description:
          'Read the entire content of a file as a string. Use this when you need to access or analyze the complete contents of a file.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                "The full relative path including the filename of the file to read. For example, 'README.md' for a file in the root directory, 'src/main.py' for a file in the src directory, or 'docs/images/diagram.png' for a file in a nested directory.",
            },
          },
          additionalProperties: false,
          required: ['path'],
        },
      },
    };
  }

  async run(args: ToolArgs): Promise<Result<ToolResult, Error>> {
    try {
      const filePath = args.path as string;
      const { directory, fileName } = this.splitPath(filePath);
      const content = this.fs.read(directory, fileName);
      return Ok(content);
    } catch (error: unknown) {
      return Err(error as Error);
    }
  }

  private splitPath(filePath: string): { directory: string; fileName: string } {
    const directory = path.dirname(filePath);
    const fileName = path.basename(filePath);
    return { directory, fileName };
  }
}

/**
 * Tool for writing content to a file, completely overwriting any existing content.
 */
export class WriteFileTool extends BaseTool {
  constructor(private fs: FilesystemGateway) {
    super();
  }

  descriptor(): ToolDescriptor {
    return {
      type: 'function',
      function: {
        name: 'write_file',
        description:
          'Write content to a file, completely overwriting any existing content. Use this when you want to replace the entire contents of a file with new content.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                "The full relative path including the filename where the file should be written. For example, 'output.txt' for a file in the root directory, 'src/main.py' for a file in the src directory, or 'docs/images/diagram.png' for a file in a nested directory.",
            },
            content: {
              type: 'string',
              description:
                "The content to write to the file. This will completely replace any existing content in the file. For example, 'Hello, world!' for a simple text file, or a JSON string for a configuration file.",
            },
          },
          additionalProperties: false,
          required: ['path', 'content'],
        },
      },
    };
  }

  async run(args: ToolArgs): Promise<Result<ToolResult, Error>> {
    try {
      const filePath = args.path as string;
      const content = args.content as string;
      const { directory, fileName } = this.splitPath(filePath);
      this.fs.write(directory, fileName, content);
      return Ok(`Successfully wrote to ${filePath}`);
    } catch (error: unknown) {
      return Err(error as Error);
    }
  }

  private splitPath(filePath: string): { directory: string; fileName: string } {
    const directory = path.dirname(filePath);
    const fileName = path.basename(filePath);
    return { directory, fileName };
  }
}

/**
 * Tool for listing all files recursively in a directory.
 */
export class ListAllFilesTool extends BaseTool {
  constructor(private fs: FilesystemGateway) {
    super();
  }

  descriptor(): ToolDescriptor {
    return {
      type: 'function',
      function: {
        name: 'list_all_files',
        description:
          'List all files recursively in the specified directory, including files in subdirectories. Use this when you need a complete inventory of all files in a directory and its subdirectories.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                "The path relative to the sandbox root to list files from recursively. For example, '.' for the root directory and all subdirectories, 'src' for the src directory and all its subdirectories, or 'docs/images' for a nested directory and its subdirectories.",
            },
          },
          additionalProperties: false,
          required: ['path'],
        },
      },
    };
  }

  async run(args: ToolArgs): Promise<Result<ToolResult, Error>> {
    try {
      const relativePath = args.path as string;
      const files = this.fs.listAllFiles(relativePath);
      return Ok(JSON.stringify(files));
    } catch (error: unknown) {
      return Err(error as Error);
    }
  }
}

/**
 * Tool for finding files matching a glob pattern.
 */
export class FindFilesByGlobTool extends BaseTool {
  constructor(private fs: FilesystemGateway) {
    super();
  }

  descriptor(): ToolDescriptor {
    return {
      type: 'function',
      function: {
        name: 'find_files_by_glob',
        description:
          "Find files matching a glob pattern in the specified directory. Use this when you need to locate files with specific patterns in their names or paths (e.g., all Python files with '*.py' or all text files in any subdirectory with '**/*.txt').",
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                "The path relative to the sandbox root to search in. For example, '.' for the root directory, 'src' for the src directory, or 'docs/images' for a nested directory.",
            },
            pattern: {
              type: 'string',
              description:
                "The glob pattern to match files against. Examples: '*.py' for all Python files in the specified directory, '**/*.txt' for all text files in the specified directory and any subdirectory, or '**/*test*.py' for all Python files with 'test' in their name in the specified directory and any subdirectory.",
            },
          },
          additionalProperties: false,
          required: ['path', 'pattern'],
        },
      },
    };
  }

  async run(args: ToolArgs): Promise<Result<ToolResult, Error>> {
    try {
      const relativePath = args.path as string;
      const pattern = args.pattern as string;
      const files = this.fs.findFilesByGlob(relativePath, pattern);
      return Ok(JSON.stringify(files));
    } catch (error: unknown) {
      return Err(error as Error);
    }
  }
}

/**
 * Tool for finding files containing text matching a regex pattern.
 */
export class FindFilesContainingTool extends BaseTool {
  constructor(private fs: FilesystemGateway) {
    super();
  }

  descriptor(): ToolDescriptor {
    return {
      type: 'function',
      function: {
        name: 'find_files_containing',
        description:
          'Find files containing text matching a regex pattern in the specified directory. Use this when you need to search for specific content across multiple files, such as finding all files that contain a particular function name or text string.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                "The path relative to the sandbox root to search in. For example, '.' for the root directory, 'src' for the src directory, or 'docs/images' for a nested directory.",
            },
            pattern: {
              type: 'string',
              description:
                "The regex pattern to search for in files. Examples: 'function\\s+main' to find files containing a main function, 'import\\s+os' to find files importing the os module, or 'TODO|FIXME' to find files containing TODO or FIXME comments. The pattern uses JavaScript's RegExp syntax.",
            },
          },
          additionalProperties: false,
          required: ['path', 'pattern'],
        },
      },
    };
  }

  async run(args: ToolArgs): Promise<Result<ToolResult, Error>> {
    try {
      const relativePath = args.path as string;
      const pattern = args.pattern as string;
      const files = this.fs.findFilesContaining(relativePath, pattern);
      return Ok(JSON.stringify(files));
    } catch (error: unknown) {
      return Err(error as Error);
    }
  }
}

/**
 * Tool for finding all lines in a file matching a regex pattern.
 */
export class FindLinesMatchingTool extends BaseTool {
  constructor(private fs: FilesystemGateway) {
    super();
  }

  descriptor(): ToolDescriptor {
    return {
      type: 'function',
      function: {
        name: 'find_lines_matching',
        description:
          'Find all lines in a file matching a regex pattern, returning both line numbers and content. Use this when you need to locate specific patterns within a single file and need to know exactly where they appear.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                "The full relative path including the filename of the file to search in. For example, 'README.md' for a file in the root directory, 'src/main.py' for a file in the src directory, or 'docs/images/diagram.png' for a file in a nested directory.",
            },
            pattern: {
              type: 'string',
              description:
                "The regex pattern to match lines against. Examples: 'def\\s+\\w+' to find all function definitions, 'class\\s+\\w+' to find all class definitions, or 'TODO|FIXME' to find all TODO or FIXME comments. The pattern uses JavaScript's RegExp syntax.",
            },
          },
          additionalProperties: false,
          required: ['path', 'pattern'],
        },
      },
    };
  }

  async run(args: ToolArgs): Promise<Result<ToolResult, Error>> {
    try {
      const filePath = args.path as string;
      const pattern = args.pattern as string;
      const { directory, fileName } = this.splitPath(filePath);
      const lines = this.fs.findLinesMatching(directory, fileName, pattern);
      return Ok(JSON.stringify(lines));
    } catch (error: unknown) {
      return Err(error as Error);
    }
  }

  private splitPath(filePath: string): { directory: string; fileName: string } {
    const directory = path.dirname(filePath);
    const fileName = path.basename(filePath);
    return { directory, fileName };
  }
}

/**
 * Tool for creating a new directory.
 */
export class CreateDirectoryTool extends BaseTool {
  constructor(private fs: FilesystemGateway) {
    super();
  }

  descriptor(): ToolDescriptor {
    return {
      type: 'function',
      function: {
        name: 'create_directory',
        description:
          'Create a new directory at the specified path. If the directory already exists, this operation will succeed without error. Use this when you need to create a directory structure before writing files to it.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                "The relative path where the directory should be created. For example, 'new_folder' for a directory in the root, 'src/new_folder' for a directory in the src directory, or 'docs/images/new_folder' for a nested directory. Parent directories will be created automatically if they don't exist.",
            },
          },
          additionalProperties: false,
          required: ['path'],
        },
      },
    };
  }

  async run(args: ToolArgs): Promise<Result<ToolResult, Error>> {
    try {
      const relativePath = args.path as string;
      const resolvedPath = this.fs.resolvePath(relativePath);
      // biome-ignore lint/plugin/nonLiteralFsPath: resolvePath checks the path and its links against the sandbox
      fs.mkdirSync(resolvedPath, { recursive: true });
      return Ok(`Successfully created directory '${relativePath}'`);
    } catch (error: unknown) {
      return Err(error as Error);
    }
  }
}
