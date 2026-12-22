/**
 * Tests for file-manager tools and FilesystemGateway
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { TimeoutError } from '../../error';
import { MatchEngineGateway } from './match-engine-gateway';
import {
  FilesystemGateway,
  ListFilesTool,
  ReadFileTool,
  WriteFileTool,
  ListAllFilesTool,
  FindFilesByGlobTool,
  FindFilesContainingTool,
  FindLinesMatchingTool,
  CreateDirectoryTool,
} from './file-manager';

/** Matches at once and arms no real time limit. */
const matchWithoutLimit = (regex: RegExp, texts: readonly string[]): boolean[] =>
  texts.map((text) => regex.test(text));

let engine: jest.SpiedFunction<MatchEngineGateway['run']>;

beforeEach(() => {
  engine = jest.spyOn(MatchEngineGateway.prototype, 'run').mockImplementation(matchWithoutLimit);
});

afterEach(() => {
  engine.mockRestore();
});

describe('FileManager sandbox containment', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'file-manager-containment-'));
    const fixtureGateway = new FilesystemGateway(tempDir);
    const createDirectory = new CreateDirectoryTool(fixtureGateway);
    expect((await createDirectory.run({ path: 'sb' })).ok).toBe(true);
    expect((await createDirectory.run({ path: 'sb2' })).ok).toBe(true);
    fixtureGateway.write('sb2', 'secret.txt', 'secret');
    gateway = new FilesystemGateway(path.join(tempDir, 'sb', '..', 'sb') + path.sep);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('should allow listing the normalized sandbox root', async () => {
    const tool = new ListFilesTool(gateway);

    const result = await tool.run({ path: '.' });

    expect(result).toEqual({ ok: true, value: '[]' });
  });

  it('should allow a descendant when the filesystem root is the sandbox', () => {
    const rootGateway = new FilesystemGateway(path.parse(tempDir).root);

    expect(rootGateway.resolvePath(tempDir)).toBe(tempDir);
  });

  it('should reject reading from a sibling whose name shares the sandbox prefix', async () => {
    const tool = new ReadFileTool(gateway);

    const result = await tool.run({ path: '../sb2/secret.txt' });

    expect(result).toEqual({
      ok: false,
      error: new Error('Path ../sb2 attempts to escape the sandbox'),
    });
  });

  it('should reject writing to a sibling whose name shares the sandbox prefix', async () => {
    const tool = new WriteFileTool(gateway);

    const result = await tool.run({ path: '../sb2/secret.txt', content: 'overwritten' });

    expect(result).toEqual({
      ok: false,
      error: new Error('Path ../sb2 attempts to escape the sandbox'),
    });
  });

  it('should reject listing a sibling whose name shares the sandbox prefix', async () => {
    const tool = new ListFilesTool(gateway);

    const result = await tool.run({ path: '../sb2' });

    expect(result).toEqual({
      ok: false,
      error: new Error('Path ../sb2 attempts to escape the sandbox'),
    });
  });

  it('should reject creating directories in a sibling whose name shares the sandbox prefix', async () => {
    const tool = new CreateDirectoryTool(gateway);

    const result = await tool.run({ path: '../sb2/newdir' });

    expect(result).toEqual({
      ok: false,
      error: new Error('Path ../sb2/newdir attempts to escape the sandbox'),
    });
  });
});

describe('FilesystemGateway file names', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;
  const escapes = 'attempts to escape the sandbox';

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-manager-names-'));
    fs.mkdirSync(path.join(tempDir, 'sb', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(tempDir, 'out'));
    fs.writeFileSync(path.join(tempDir, 'out', 'secret.txt'), 'secret');
    fs.writeFileSync(path.join(tempDir, 'sb', 'sub', 'inside.txt'), 'inside');
    gateway = new FilesystemGateway(path.join(tempDir, 'sb'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('should refuse to read a file name that leaves the sandbox', () => {
    expect(() => gateway.read('.', '../out/secret.txt')).toThrow(escapes);
  });

  it('should refuse to search a file name that leaves the sandbox', () => {
    expect(() => gateway.findLinesMatching('.', '../out/secret.txt', 'secret')).toThrow(escapes);
  });

  it('should refuse to write a file name that leaves the sandbox', () => {
    expect(() => gateway.write('.', '../out/new.txt', 'text')).toThrow(escapes);
  });

  it('should leave the outside folder unchanged after a refused write', () => {
    expect(() => gateway.write('sub', '../../out/new.txt', 'text')).toThrow();

    expect(fs.readdirSync(path.join(tempDir, 'out'))).toEqual(['secret.txt']);
  });

  it('should read a file name that has a folder inside the sandbox', () => {
    expect(gateway.read('.', 'sub/inside.txt')).toBe('inside');
  });

  it('should read a file name that goes up but stays inside the sandbox', () => {
    expect(gateway.read('sub', '../sub/inside.txt')).toBe('inside');
  });

  it('should search a file name that has a folder inside the sandbox', () => {
    expect(gateway.findLinesMatching('.', 'sub/inside.txt', 'in')).toEqual([
      { line_number: 1, content: 'inside' },
    ]);
  });

  it('should write a file name that has a folder inside the sandbox', () => {
    gateway.write('.', 'sub/new.txt', 'text');

    expect(fs.readFileSync(path.join(tempDir, 'sb', 'sub', 'new.txt'), 'utf-8')).toBe('text');
  });
});

describe('FilesystemGateway symbolic links', () => {
  let tempDir: string;
  let sandbox: string;
  let outside: string;
  let gateway: FilesystemGateway;
  const escapes = 'attempts to escape the sandbox';
  const link = (target: string, ...name: string[]) =>
    fs.symlinkSync(target, path.join(sandbox, ...name));

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-manager-links-'));
    sandbox = path.join(tempDir, 'sb');
    outside = path.join(tempDir, 'out');
    fs.mkdirSync(path.join(sandbox, 'real'), { recursive: true });
    fs.mkdirSync(path.join(outside, 'deep'), { recursive: true });
    fs.writeFileSync(path.join(sandbox, 'real', 'inside.txt'), 'inside');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    gateway = new FilesystemGateway(sandbox);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('that lead outside', () => {
    it('should refuse to read a linked file', () => {
      link(path.join(outside, 'secret.txt'), 'file-link');

      expect(() => gateway.read('.', 'file-link')).toThrow(escapes);
    });

    it('should refuse to search a linked file', () => {
      link(path.join(outside, 'secret.txt'), 'file-link');

      expect(() => gateway.findLinesMatching('.', 'file-link', 'secret')).toThrow(escapes);
    });

    it('should refuse to read a file below a linked directory', () => {
      link(outside, 'dir-link');

      expect(() => gateway.read('dir-link', 'secret.txt')).toThrow(escapes);
    });

    it('should refuse a relative link', () => {
      link('../out/secret.txt', 'file-link');

      expect(() => gateway.read('.', 'file-link')).toThrow(escapes);
    });

    it('should refuse a chain of links', () => {
      link(outside, 'first');
      link('first', 'second');

      expect(() => gateway.read('second', 'secret.txt')).toThrow(escapes);
    });

    it('should refuse to list a linked directory', () => {
      link(outside, 'dir-link');

      expect(() => gateway.ls('dir-link')).toThrow(escapes);
    });

    it.each([
      ['listAllFiles', () => gateway.listAllFiles('dir-link')],
      ['findFilesByGlob', () => gateway.findFilesByGlob('dir-link', '*')],
      ['findFilesContaining', () => gateway.findFilesContaining('dir-link', 'secret')],
    ])('should refuse to start %s in a linked directory', (_name, search) => {
      link(outside, 'dir-link');

      expect(search).toThrow(escapes);
    });

    it('should refuse to write through a linked file', () => {
      link(path.join(outside, 'secret.txt'), 'file-link');

      expect(() => gateway.write('.', 'file-link', 'changed')).toThrow(escapes);
      expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf-8')).toBe('secret');
    });

    it('should refuse to write a new file below a linked directory', () => {
      link(outside, 'dir-link');

      expect(() => gateway.write('dir-link', 'new.txt', 'text')).toThrow(escapes);
      expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false);
    });

    it('should refuse to write through a dangling link', () => {
      link(path.join(outside, 'new.txt'), 'dangling');

      expect(() => gateway.write('.', 'dangling', 'text')).toThrow(escapes);
      expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false);
    });

    it('should refuse a dangling link whose target passes through another link', () => {
      link(path.join(outside, 'deep'), 'deep-link');
      link('deep-link/../new.txt', 'dangling');

      expect(() => gateway.write('.', 'dangling', 'text')).toThrow(escapes);
    });

    it('should refuse to create a directory below a linked directory', async () => {
      link(outside, 'dir-link');

      const result = await new CreateDirectoryTool(gateway).run({ path: 'dir-link/a/b' });

      expect(result).toEqual({
        ok: false,
        error: new Error('Path dir-link/a/b attempts to escape the sandbox'),
      });
      expect(fs.existsSync(path.join(outside, 'a'))).toBe(false);
    });

    it('should return the refusal as an error of the read tool', async () => {
      link(path.join(outside, 'secret.txt'), 'file-link');

      const result = await new ReadFileTool(gateway).run({ path: 'file-link' });

      expect(result).toEqual({
        ok: false,
        error: new Error('Path file-link attempts to escape the sandbox'),
      });
    });
  });

  describe('that stay inside', () => {
    it('should read a linked file', () => {
      link('real/inside.txt', 'file-link');

      expect(gateway.read('.', 'file-link')).toBe('inside');
    });

    it('should list a linked directory', () => {
      link('real', 'dir-link');

      expect(gateway.ls('dir-link')).toEqual([path.join('dir-link', 'inside.txt')]);
    });

    it('should write a new file below a linked directory', () => {
      link('real', 'dir-link');

      gateway.write('dir-link', 'new.txt', 'text');

      expect(fs.readFileSync(path.join(sandbox, 'real', 'new.txt'), 'utf-8')).toBe('text');
    });

    it('should write through a dangling link', () => {
      link('real/new.txt', 'dangling');

      gateway.write('.', 'dangling', 'text');

      expect(fs.readFileSync(path.join(sandbox, 'real', 'new.txt'), 'utf-8')).toBe('text');
    });

    it('should work when the base path is a link', () => {
      fs.symlinkSync(sandbox, path.join(tempDir, 'base-link'));
      const linked = new FilesystemGateway(path.join(tempDir, 'base-link'));

      linked.write('real', 'new.txt', 'text');

      expect(linked.read('real', 'new.txt')).toBe('text');
    });

    it('should create nested directories in a new folder', async () => {
      const result = await new CreateDirectoryTool(gateway).run({ path: 'a/b/c' });

      expect(result.ok).toBe(true);
      expect(gateway.ls('a/b')).toEqual([path.join('a', 'b', 'c')]);
    });

    it('should give the usual error for a file in a folder that does not exist', () => {
      expect(() => gateway.write('missing', 'new.txt', 'text')).toThrow('ENOENT');
    });
  });

  describe('in recursive searches', () => {
    const searches: Array<[string, (start: string) => string[]]> = [
      ['listAllFiles', (start) => gateway.listAllFiles(start)],
      ['findFilesByGlob', (start) => gateway.findFilesByGlob(start, '*')],
      ['findFilesContaining', (start) => gateway.findFilesContaining(start, 'inside|secret')],
    ];
    const inside = path.join('real', 'inside.txt');

    it.each(searches)('should skip outside links in %s', (_name, search) => {
      link(outside, 'dir-link');
      link(path.join(outside, 'secret.txt'), 'file-link');

      expect(search('.')).toEqual([inside]);
    });

    it.each(searches)('should skip dangling links in %s', (_name, search) => {
      link('nowhere', 'dangling');

      expect(search('.')).toEqual([inside]);
    });

    it.each(searches)('should stop at link cycles in %s', (_name, search) => {
      link('..', 'real', 'up');
      link('self', 'self');

      expect(search('.')).toEqual([inside]);
    });

    it.each(searches)('should include a linked file that stays inside in %s', (_name, search) => {
      link('real/inside.txt', 'file-link');

      expect(search('.').sort()).toEqual(['file-link', inside]);
    });

    it.each(searches)('should give a directory once, by its own path, in %s', (_name, search) => {
      link('real', 'a-link');

      expect(search('.')).toEqual([inside]);
    });

    it.each(searches)(
      'should follow a link to another folder of the sandbox in %s',
      (_n, search) => {
        fs.mkdirSync(path.join(sandbox, 'other'));
        link('../real', 'other', 'dir-link');

        expect(search('other')).toEqual([path.join('other', 'dir-link', 'inside.txt')]);
      }
    );

    it.each(searches)('should give nothing below a file in %s', (_name, search) => {
      expect(search('real/inside.txt/below')).toEqual([]);
    });
  });
});

describe('FilesystemGateway pattern matching limits', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;
  const timeout = {
    ok: false,
    error: new TimeoutError(
      'Pattern matching took longer than 20 ms and was stopped. Use a simpler pattern.'
    ),
  };
  const engineTimesOut = () => {
    throw Object.assign(new Error('Script execution timed out'), {
      code: 'ERR_SCRIPT_EXECUTION_TIMEOUT',
    });
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-manager-limits-'));
    fs.writeFileSync(path.join(tempDir, 'a.txt'), 'text');
    gateway = new FilesystemGateway(tempDir, { matchTimeoutMs: 20 });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('should return an error when the engine stops a line search', async () => {
    engine.mockImplementation(engineTimesOut);

    const result = await new FindLinesMatchingTool(gateway).run({ path: 'a.txt', pattern: 'x' });

    expect(result).toEqual(timeout);
  });

  it('should return an error when the engine stops a content search', async () => {
    engine.mockImplementation(engineTimesOut);

    const result = await new FindFilesContainingTool(gateway).run({ path: '.', pattern: 'x' });

    expect(result).toEqual(timeout);
  });

  it('should return an error when the engine stops a glob search', async () => {
    engine.mockImplementation(engineTimesOut);

    const result = await new FindFilesByGlobTool(gateway).run({ path: '.', pattern: '*' });

    expect(result).toEqual(timeout);
  });

  it('should give the engine the limit of the gateway', () => {
    gateway.findLinesMatching('.', 'a.txt', 'x');

    expect(engine).toHaveBeenCalledWith(/x/, ['text'], 20);
  });

  it('should give the engine a limit of one second by default', () => {
    new FilesystemGateway(tempDir).findLinesMatching('.', 'a.txt', 'x');

    expect(engine).toHaveBeenCalledWith(/x/, ['text'], 1000);
  });

  it('should share one limit over the batches of a content search', () => {
    const filler = 'x'.repeat(1_000_000);
    for (const name of ['one', 'two', 'three']) {
      fs.writeFileSync(path.join(tempDir, name), filler);
    }
    engine.mockImplementation((regex, texts) => {
      jest.advanceTimersByTime(12);
      return matchWithoutLimit(regex, texts);
    });

    expect(() => gateway.findFilesContaining('.', 'needle')).toThrow(TimeoutError);
    expect(engine.mock.calls.map((call) => call[2])).toEqual([20, 8]);
  });

  it('should return an error for an invalid pattern', async () => {
    const result = await new FindFilesContainingTool(gateway).run({ path: '.', pattern: '(' });

    expect(result).toEqual({ ok: false, error: expect.any(SyntaxError) });
  });

  it('should refuse a limit that is not a positive whole number', () => {
    expect(() => new FilesystemGateway(tempDir, { matchTimeoutMs: 0 })).toThrow(RangeError);
  });

  it('should treat regular expression syntax in a glob as plain text', () => {
    const defaults = new FilesystemGateway(tempDir);
    fs.writeFileSync(path.join(tempDir, 'a+(b)[c].txt'), '');

    expect(defaults.findFilesByGlob('.', 'a+(b)[c].*')).toEqual(['a+(b)[c].txt']);
  });

  it('should find matches in more text than one batch holds', () => {
    const defaults = new FilesystemGateway(tempDir);
    const filler = 'x'.repeat(700_000);
    for (const name of ['one', 'two', 'three']) {
      fs.writeFileSync(path.join(tempDir, name), `${filler}needle`);
    }

    expect(defaults.findFilesContaining('.', 'needle').sort()).toEqual(['one', 'three', 'two']);
  });
});

describe('FilesystemGateway', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-manager-test-'));
    gateway = new FilesystemGateway(tempDir);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('constructor', () => {
    it('should create gateway with valid directory', () => {
      expect(gateway).toBeDefined();
    });

    it('should throw error if base path does not exist', () => {
      const nonExistentPath = path.join(tempDir, 'nonexistent');
      expect(() => new FilesystemGateway(nonExistentPath)).toThrow(
        `Base path ${nonExistentPath} is not a directory`
      );
    });

    it('should throw error if base path is not a directory', () => {
      const filePath = path.join(tempDir, 'file.txt');
      fs.writeFileSync(filePath, 'content');
      expect(() => new FilesystemGateway(filePath)).toThrow(
        `Base path ${filePath} is not a directory`
      );
    });
  });

  describe('resolvePath sandbox validation', () => {
    it('should prevent path traversal with ../', () => {
      expect(() => gateway.ls('../')).toThrow('attempts to escape the sandbox');
    });

    it('should prevent path traversal with absolute paths', () => {
      expect(() => gateway.ls('/etc')).toThrow('attempts to escape the sandbox');
    });

    it('should allow valid relative paths', () => {
      const result = gateway.ls('.');
      expect(Array.isArray(result)).toBe(true);
    });
  });

  describe('ls', () => {
    beforeEach(() => {
      fs.writeFileSync(path.join(tempDir, 'file1.txt'), 'content');
      fs.writeFileSync(path.join(tempDir, 'file2.md'), 'content');
      fs.mkdirSync(path.join(tempDir, 'subdir'));
      fs.writeFileSync(path.join(tempDir, 'subdir', 'file3.txt'), 'content');
    });

    it('should list files in root directory', () => {
      const files = gateway.ls('.');
      expect(files).toHaveLength(3);
      expect(files).toContain('file1.txt');
      expect(files).toContain('file2.md');
      expect(files).toContain('subdir');
    });

    it('should list files in subdirectory', () => {
      const files = gateway.ls('subdir');
      expect(files).toHaveLength(1);
      expect(files).toContain('subdir/file3.txt');
    });

    it('should return empty array for empty directory', () => {
      const emptyDir = path.join(tempDir, 'empty');
      fs.mkdirSync(emptyDir);
      const files = gateway.ls('empty');
      expect(files).toHaveLength(0);
    });
  });

  describe('listAllFiles', () => {
    beforeEach(() => {
      fs.writeFileSync(path.join(tempDir, 'file1.txt'), 'content');
      fs.mkdirSync(path.join(tempDir, 'subdir'));
      fs.writeFileSync(path.join(tempDir, 'subdir', 'file2.txt'), 'content');
      fs.mkdirSync(path.join(tempDir, 'subdir', 'nested'));
      fs.writeFileSync(path.join(tempDir, 'subdir', 'nested', 'file3.txt'), 'content');
    });

    it('should list all files recursively', () => {
      const files = gateway.listAllFiles('.');
      expect(files).toHaveLength(3);
      expect(files).toContain('file1.txt');
      expect(files).toContain('subdir/file2.txt');
      expect(files).toContain('subdir/nested/file3.txt');
    });

    it('should list files in subdirectory recursively', () => {
      const files = gateway.listAllFiles('subdir');
      expect(files).toHaveLength(2);
      expect(files).toContain('subdir/file2.txt');
      expect(files).toContain('subdir/nested/file3.txt');
    });

    it('should return empty array for empty directory', () => {
      const emptyDir = path.join(tempDir, 'empty');
      fs.mkdirSync(emptyDir);
      const files = gateway.listAllFiles('empty');
      expect(files).toHaveLength(0);
    });

    it('should handle non-existent directory', () => {
      const files = gateway.listAllFiles('nonexistent');
      expect(files).toHaveLength(0);
    });
  });

  describe('findFilesByGlob', () => {
    beforeEach(() => {
      fs.writeFileSync(path.join(tempDir, 'file1.txt'), 'content');
      fs.writeFileSync(path.join(tempDir, 'file2.md'), 'content');
      fs.mkdirSync(path.join(tempDir, 'subdir'));
      fs.writeFileSync(path.join(tempDir, 'subdir', 'file3.txt'), 'content');
      fs.writeFileSync(path.join(tempDir, 'subdir', 'test.py'), 'content');
    });

    it('should find files matching wildcard pattern', () => {
      const files = gateway.findFilesByGlob('.', '*.txt');
      expect(files).toHaveLength(2);
      expect(files).toContain('file1.txt');
      expect(files).toContain('subdir/file3.txt');
    });

    it('should find files matching specific extension', () => {
      const files = gateway.findFilesByGlob('.', '*.md');
      expect(files).toHaveLength(1);
      expect(files).toContain('file2.md');
    });

    it('should find files matching pattern with question mark', () => {
      const files = gateway.findFilesByGlob('.', 'file?.txt');
      expect(files).toHaveLength(2);
    });

    it('should return empty array when no files match', () => {
      const files = gateway.findFilesByGlob('.', '*.java');
      expect(files).toHaveLength(0);
    });

    it('should handle non-existent directory', () => {
      const files = gateway.findFilesByGlob('nonexistent', '*.txt');
      expect(files).toHaveLength(0);
    });
  });

  describe('findFilesContaining', () => {
    beforeEach(() => {
      fs.writeFileSync(path.join(tempDir, 'file1.txt'), 'hello world\nfoo bar');
      fs.writeFileSync(path.join(tempDir, 'file2.txt'), 'just some text');
      fs.mkdirSync(path.join(tempDir, 'subdir'));
      fs.writeFileSync(path.join(tempDir, 'subdir', 'file3.txt'), 'hello again');
    });

    it('should find files containing pattern', () => {
      const files = gateway.findFilesContaining('.', 'hello');
      expect(files).toHaveLength(2);
      expect(files).toContain('file1.txt');
      expect(files).toContain('subdir/file3.txt');
    });

    it('should find files with regex pattern', () => {
      const files = gateway.findFilesContaining('.', 'foo|hello');
      expect(files).toHaveLength(2);
    });

    it('should return empty array when no files match', () => {
      const files = gateway.findFilesContaining('.', 'nonexistent');
      expect(files).toHaveLength(0);
    });

    it('should skip binary files gracefully', () => {
      // Create a file that might fail to read as text
      const binaryPath = path.join(tempDir, 'binary.bin');
      fs.writeFileSync(binaryPath, Buffer.from([0xff, 0xfe, 0xfd]));
      const files = gateway.findFilesContaining('.', 'hello');
      expect(files).toHaveLength(2);
    });

    it('should handle non-existent directory', () => {
      const files = gateway.findFilesContaining('nonexistent', 'pattern');
      expect(files).toHaveLength(0);
    });
  });

  describe('findLinesMatching', () => {
    beforeEach(() => {
      const content = `line 1: hello world
line 2: foo bar
line 3: hello again
line 4: just text
line 5: HELLO uppercase`;
      fs.writeFileSync(path.join(tempDir, 'test.txt'), content);
    });

    it('should find all lines matching pattern', () => {
      const lines = gateway.findLinesMatching('.', 'test.txt', 'hello');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toEqual({ line_number: 1, content: 'line 1: hello world' });
      expect(lines[1]).toEqual({ line_number: 3, content: 'line 3: hello again' });
    });

    it('should support case-insensitive regex', () => {
      const lines = gateway.findLinesMatching('.', 'test.txt', '[Hh][Ee][Ll][Ll][Oo]');
      expect(lines).toHaveLength(3);
    });

    it('should support regex patterns', () => {
      const lines = gateway.findLinesMatching('.', 'test.txt', 'line \\d+:');
      expect(lines).toHaveLength(5);
    });

    it('should return empty array when no lines match', () => {
      const lines = gateway.findLinesMatching('.', 'test.txt', 'nonexistent');
      expect(lines).toHaveLength(0);
    });
  });

  describe('read', () => {
    it('should read file content', () => {
      const content = 'test content';
      fs.writeFileSync(path.join(tempDir, 'test.txt'), content);
      const result = gateway.read('.', 'test.txt');
      expect(result).toBe(content);
    });

    it('should read file from subdirectory', () => {
      const content = 'nested content';
      fs.mkdirSync(path.join(tempDir, 'subdir'));
      fs.writeFileSync(path.join(tempDir, 'subdir', 'test.txt'), content);
      const result = gateway.read('subdir', 'test.txt');
      expect(result).toBe(content);
    });

    it('should read UTF-8 content correctly', () => {
      const content = 'Hello 世界 🌍';
      fs.writeFileSync(path.join(tempDir, 'utf8.txt'), content, 'utf-8');
      const result = gateway.read('.', 'utf8.txt');
      expect(result).toBe(content);
    });
  });

  describe('write', () => {
    it('should write file content', () => {
      const content = 'test content';
      gateway.write('.', 'test.txt', content);
      const result = fs.readFileSync(path.join(tempDir, 'test.txt'), 'utf-8');
      expect(result).toBe(content);
    });

    it('should write to subdirectory', () => {
      const content = 'nested content';
      fs.mkdirSync(path.join(tempDir, 'subdir'));
      gateway.write('subdir', 'test.txt', content);
      const result = fs.readFileSync(path.join(tempDir, 'subdir', 'test.txt'), 'utf-8');
      expect(result).toBe(content);
    });

    it('should overwrite existing file', () => {
      fs.writeFileSync(path.join(tempDir, 'test.txt'), 'old content');
      gateway.write('.', 'test.txt', 'new content');
      const result = fs.readFileSync(path.join(tempDir, 'test.txt'), 'utf-8');
      expect(result).toBe('new content');
    });

    it('should write UTF-8 content correctly', () => {
      const content = 'Hello 世界 🌍';
      gateway.write('.', 'utf8.txt', content);
      const result = fs.readFileSync(path.join(tempDir, 'utf8.txt'), 'utf-8');
      expect(result).toBe(content);
    });
  });
});

describe('ListFilesTool', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;
  let tool: ListFilesTool;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'list-files-test-'));
    gateway = new FilesystemGateway(tempDir);
    tool = new ListFilesTool(gateway);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('descriptor', () => {
    it('should return tool descriptor', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.type).toBe('function');
      expect(descriptor.function.name).toBe('list_files');
      expect(descriptor.function.description).toContain('List files');
    });

    it('should have required parameters', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.function.parameters.required).toContain('path');
    });

    it('should have optional extension parameter', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.function.parameters.properties?.extension).toBeDefined();
      expect(descriptor.function.parameters.required).not.toContain('extension');
    });
  });

  describe('run', () => {
    beforeEach(() => {
      fs.writeFileSync(path.join(tempDir, 'file1.txt'), 'content');
      fs.writeFileSync(path.join(tempDir, 'file2.md'), 'content');
      fs.writeFileSync(path.join(tempDir, 'file3.txt'), 'content');
    });

    it('should list all files when no extension specified', async () => {
      const result = await tool.run({ path: '.' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        const files = JSON.parse(result.value as string);
        expect(files).toHaveLength(3);
      }
    });

    it('should filter by extension', async () => {
      const result = await tool.run({ path: '.', extension: '.txt' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        const files = JSON.parse(result.value as string);
        expect(files).toHaveLength(2);
        expect(files).toContain('file1.txt');
        expect(files).toContain('file3.txt');
      }
    });

    it('should return error for invalid path', async () => {
      const result = await tool.run({ path: '../' });
      expect(result.ok).toBe(false);
    });
  });
});

describe('ReadFileTool', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;
  let tool: ReadFileTool;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-file-test-'));
    gateway = new FilesystemGateway(tempDir);
    tool = new ReadFileTool(gateway);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('descriptor', () => {
    it('should return tool descriptor', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.type).toBe('function');
      expect(descriptor.function.name).toBe('read_file');
      expect(descriptor.function.description).toContain('Read');
    });

    it('should have required path parameter', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.function.parameters.required).toContain('path');
    });
  });

  describe('run', () => {
    it('should read file content', async () => {
      const content = 'test content';
      fs.writeFileSync(path.join(tempDir, 'test.txt'), content);
      const result = await tool.run({ path: 'test.txt' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toBe(content);
      }
    });

    it('should read file from subdirectory', async () => {
      fs.mkdirSync(path.join(tempDir, 'subdir'));
      const content = 'nested content';
      fs.writeFileSync(path.join(tempDir, 'subdir', 'test.txt'), content);
      const result = await tool.run({ path: 'subdir/test.txt' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toBe(content);
      }
    });

    it('should return error for nonexistent file', async () => {
      const result = await tool.run({ path: 'nonexistent.txt' });
      expect(result.ok).toBe(false);
    });

    it('should return error for path traversal', async () => {
      const result = await tool.run({ path: '../test.txt' });
      expect(result.ok).toBe(false);
    });
  });
});

describe('WriteFileTool', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;
  let tool: WriteFileTool;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'write-file-test-'));
    gateway = new FilesystemGateway(tempDir);
    tool = new WriteFileTool(gateway);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('descriptor', () => {
    it('should return tool descriptor', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.type).toBe('function');
      expect(descriptor.function.name).toBe('write_file');
      expect(descriptor.function.description).toContain('Write');
    });

    it('should have required parameters', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.function.parameters.required).toContain('path');
      expect(descriptor.function.parameters.required).toContain('content');
    });
  });

  describe('run', () => {
    it('should write file content', async () => {
      const content = 'test content';
      const result = await tool.run({ path: 'test.txt', content });
      expect(result.ok).toBe(true);
      const fileContent = fs.readFileSync(path.join(tempDir, 'test.txt'), 'utf-8');
      expect(fileContent).toBe(content);
    });

    it('should write to subdirectory', async () => {
      fs.mkdirSync(path.join(tempDir, 'subdir'));
      const content = 'nested content';
      const result = await tool.run({ path: 'subdir/test.txt', content });
      expect(result.ok).toBe(true);
      const fileContent = fs.readFileSync(path.join(tempDir, 'subdir', 'test.txt'), 'utf-8');
      expect(fileContent).toBe(content);
    });

    it('should overwrite existing file', async () => {
      fs.writeFileSync(path.join(tempDir, 'test.txt'), 'old content');
      const result = await tool.run({ path: 'test.txt', content: 'new content' });
      expect(result.ok).toBe(true);
      const fileContent = fs.readFileSync(path.join(tempDir, 'test.txt'), 'utf-8');
      expect(fileContent).toBe('new content');
    });

    it('should return success message', async () => {
      const result = await tool.run({ path: 'test.txt', content: 'content' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toContain('Successfully wrote');
      }
    });

    it('should return error for path traversal', async () => {
      const result = await tool.run({ path: '../test.txt', content: 'content' });
      expect(result.ok).toBe(false);
    });
  });
});

describe('ListAllFilesTool', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;
  let tool: ListAllFilesTool;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'list-all-files-test-'));
    gateway = new FilesystemGateway(tempDir);
    tool = new ListAllFilesTool(gateway);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('descriptor', () => {
    it('should return tool descriptor', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.type).toBe('function');
      expect(descriptor.function.name).toBe('list_all_files');
      expect(descriptor.function.description).toContain('recursively');
    });
  });

  describe('run', () => {
    beforeEach(() => {
      fs.writeFileSync(path.join(tempDir, 'file1.txt'), 'content');
      fs.mkdirSync(path.join(tempDir, 'subdir'));
      fs.writeFileSync(path.join(tempDir, 'subdir', 'file2.txt'), 'content');
    });

    it('should list all files recursively', async () => {
      const result = await tool.run({ path: '.' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        const files = JSON.parse(result.value as string);
        expect(files).toHaveLength(2);
        expect(files).toContain('file1.txt');
        expect(files).toContain('subdir/file2.txt');
      }
    });

    it('should return error for invalid path', async () => {
      const result = await tool.run({ path: '../' });
      expect(result.ok).toBe(false);
    });
  });
});

describe('FindFilesByGlobTool', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;
  let tool: FindFilesByGlobTool;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'find-glob-test-'));
    gateway = new FilesystemGateway(tempDir);
    tool = new FindFilesByGlobTool(gateway);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('descriptor', () => {
    it('should return tool descriptor', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.type).toBe('function');
      expect(descriptor.function.name).toBe('find_files_by_glob');
      expect(descriptor.function.description).toContain('glob pattern');
    });

    it('should have required parameters', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.function.parameters.required).toContain('path');
      expect(descriptor.function.parameters.required).toContain('pattern');
    });
  });

  describe('run', () => {
    beforeEach(() => {
      fs.writeFileSync(path.join(tempDir, 'file1.txt'), 'content');
      fs.writeFileSync(path.join(tempDir, 'file2.md'), 'content');
      fs.mkdirSync(path.join(tempDir, 'subdir'));
      fs.writeFileSync(path.join(tempDir, 'subdir', 'file3.txt'), 'content');
    });

    it('should find files by pattern', async () => {
      const result = await tool.run({ path: '.', pattern: '*.txt' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        const files = JSON.parse(result.value as string);
        expect(files).toHaveLength(2);
      }
    });

    it('should return error for invalid path', async () => {
      const result = await tool.run({ path: '../', pattern: '*.txt' });
      expect(result.ok).toBe(false);
    });
  });
});

describe('FindFilesContainingTool', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;
  let tool: FindFilesContainingTool;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'find-containing-test-'));
    gateway = new FilesystemGateway(tempDir);
    tool = new FindFilesContainingTool(gateway);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('descriptor', () => {
    it('should return tool descriptor', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.type).toBe('function');
      expect(descriptor.function.name).toBe('find_files_containing');
      expect(descriptor.function.description).toContain('containing');
    });

    it('should have required parameters', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.function.parameters.required).toContain('path');
      expect(descriptor.function.parameters.required).toContain('pattern');
    });
  });

  describe('run', () => {
    beforeEach(() => {
      fs.writeFileSync(path.join(tempDir, 'file1.txt'), 'hello world');
      fs.writeFileSync(path.join(tempDir, 'file2.txt'), 'goodbye world');
    });

    it('should find files containing pattern', async () => {
      const result = await tool.run({ path: '.', pattern: 'hello' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        const files = JSON.parse(result.value as string);
        expect(files).toHaveLength(1);
        expect(files).toContain('file1.txt');
      }
    });

    it('should return error for invalid path', async () => {
      const result = await tool.run({ path: '../', pattern: 'hello' });
      expect(result.ok).toBe(false);
    });
  });
});

describe('FindLinesMatchingTool', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;
  let tool: FindLinesMatchingTool;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'find-lines-test-'));
    gateway = new FilesystemGateway(tempDir);
    tool = new FindLinesMatchingTool(gateway);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('descriptor', () => {
    it('should return tool descriptor', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.type).toBe('function');
      expect(descriptor.function.name).toBe('find_lines_matching');
      expect(descriptor.function.description).toContain('lines');
    });

    it('should have required parameters', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.function.parameters.required).toContain('path');
      expect(descriptor.function.parameters.required).toContain('pattern');
    });
  });

  describe('run', () => {
    beforeEach(() => {
      const content = `line 1: hello world
line 2: foo bar
line 3: hello again`;
      fs.writeFileSync(path.join(tempDir, 'test.txt'), content);
    });

    it('should find lines matching pattern', async () => {
      const result = await tool.run({ path: 'test.txt', pattern: 'hello' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        const lines = JSON.parse(result.value as string);
        expect(lines).toHaveLength(2);
        expect(lines[0]).toEqual({ line_number: 1, content: 'line 1: hello world' });
        expect(lines[1]).toEqual({ line_number: 3, content: 'line 3: hello again' });
      }
    });

    it('should return error for invalid path', async () => {
      const result = await tool.run({ path: '../test.txt', pattern: 'hello' });
      expect(result.ok).toBe(false);
    });

    it('should return error for nonexistent file', async () => {
      const result = await tool.run({ path: 'nonexistent.txt', pattern: 'hello' });
      expect(result.ok).toBe(false);
    });
  });
});

describe('CreateDirectoryTool', () => {
  let tempDir: string;
  let gateway: FilesystemGateway;
  let tool: CreateDirectoryTool;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'create-dir-test-'));
    gateway = new FilesystemGateway(tempDir);
    tool = new CreateDirectoryTool(gateway);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('descriptor', () => {
    it('should return tool descriptor', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.type).toBe('function');
      expect(descriptor.function.name).toBe('create_directory');
      expect(descriptor.function.description).toContain('directory');
    });

    it('should have required path parameter', () => {
      const descriptor = tool.descriptor();
      expect(descriptor.function.parameters.required).toContain('path');
    });
  });

  describe('run', () => {
    it('should create directory', async () => {
      const result = await tool.run({ path: 'newdir' });
      expect(result.ok).toBe(true);
      expect(fs.existsSync(path.join(tempDir, 'newdir'))).toBe(true);
    });

    it('should create nested directories', async () => {
      const result = await tool.run({ path: 'parent/child/grandchild' });
      expect(result.ok).toBe(true);
      expect(fs.existsSync(path.join(tempDir, 'parent', 'child', 'grandchild'))).toBe(true);
    });

    it('should succeed if directory already exists', async () => {
      fs.mkdirSync(path.join(tempDir, 'existing'));
      const result = await tool.run({ path: 'existing' });
      expect(result.ok).toBe(true);
    });

    it('should return success message', async () => {
      const result = await tool.run({ path: 'newdir' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toContain('Successfully created');
      }
    });

    it('should return error for path traversal', async () => {
      const result = await tool.run({ path: '../outside' });
      expect(result.ok).toBe(false);
    });
  });
});
