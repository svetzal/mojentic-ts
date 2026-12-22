# Example: File Tools

The file tools let a model work with files inside one directory, the sandbox. They are
reference implementations: use them directly, or adapt them.

Each tool takes a `FilesystemGateway`, which holds the sandbox and checks every path.

## Available Tools

| Class | Tool name | Purpose |
|-------|-----------|---------|
| `ListFilesTool` | `list_files` | List one directory, with an optional extension filter |
| `ListAllFilesTool` | `list_all_files` | List a directory and its subdirectories |
| `ReadFileTool` | `read_file` | Read a file |
| `WriteFileTool` | `write_file` | Write a file and replace its content |
| `CreateDirectoryTool` | `create_directory` | Create a directory and its parents |
| `FindFilesByGlobTool` | `find_files_by_glob` | Find files by path |
| `FindFilesContainingTool` | `find_files_containing` | Find files by content, with a regular expression |
| `FindLinesMatchingTool` | `find_lines_matching` | Find lines in a file, with a regular expression |

## Usage

The main entry point does not export the file tools. Import them from their module:

```typescript
import { LlmBroker, Message, OllamaGateway } from 'mojentic';
import {
  FilesystemGateway,
  ReadFileTool,
  WriteFileTool,
} from 'mojentic/dist/llm/tools/file-manager';

const broker = new LlmBroker('qwen3:32b', new OllamaGateway());

const files = new FilesystemGateway('./workspace');
const tools = [new ReadFileTool(files), new WriteFileTool(files)];

const result = await broker.generate(
  [Message.user("Create a file named 'hello.txt' with the content 'Hello, World!'")],
  tools
);
```

The directory must exist before you create the gateway.

## Security

### Paths

The gateway refuses a path that leads outside the sandbox. It checks the path as written, and
again after it follows the symbolic links in it. This includes paths of new files and folders.
The tool then returns an error, and the model can read it.

Symbolic links that stay inside the sandbox work. The recursive searches treat links in this way:

- They skip a link that leads outside, leads nowhere or forms a cycle.
- They visit each directory once. Files in a linked directory have the path without the link,
  if the search finds that path too.

`list_files` shows the name of every entry, also of a link that leads outside. The target stays
closed.

The sandbox has these limits:

- The gateway checks a path and then uses it. Another process that can change the sandbox can
  put a link there between the two steps.
- A hard link to an outside file looks like any other file.

If untrusted processes can write to the directory, use the isolation of the operating system too,
such as a container.

### Patterns

In a glob, `*` stands for any text, also across folders, and `?` for one character. Every other
character stands for itself. A glob can match a part of the path.

Some patterns take a very long time to match. Each search can thus spend at most 1000 ms on
matching. Time to read files does not count. A search that passes the limit fails with a
`TimeoutError`, and gives no partial result. Change the limit for large directories:

```typescript
const files = new FilesystemGateway('./workspace', { matchTimeoutMs: 5000 });
```

A search blocks the event loop of Node.js while it runs. Keep the limit low in a server.
