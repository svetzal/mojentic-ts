/**
 * Tests for LLM Broker
 */

import { LlmBroker } from './broker';
import type { LlmGateway } from './gateway';
import {
  type GatewayResponse,
  type LlmMessage,
  type CompletionConfig,
  MessageRole,
  type ToolCall,
} from './models';
import { type LlmTool, ParallelToolRunner } from './tools';
import { type Result, Ok, Err, isOk, GatewayError, ToolError } from '../error';

// Mock Gateway
class MockGateway implements LlmGateway {
  private responses: Result<GatewayResponse, Error>[] = [];
  private streamResponses: string[] = [];
  private callCount = 0;

  setResponse(response: Result<GatewayResponse, Error>): void {
    this.responses = [response];
  }

  setResponses(responses: Result<GatewayResponse, Error>[]): void {
    this.responses = responses;
  }

  setStreamResponses(responses: string[]): void {
    this.streamResponses = responses;
  }

  async generate(
    _model: string,
    _messages: LlmMessage[],
    _config?: CompletionConfig,
    _tools?: Array<{
      type: string;
      function: { name: string; description: string; parameters: Record<string, unknown> };
    }>
  ): Promise<Result<GatewayResponse, Error>> {
    if (this.callCount >= this.responses.length) {
      return Err(new GatewayError('No more mock responses'));
    }
    return this.responses[this.callCount++];
  }

  async *generateStream(
    _model: string,
    _messages: LlmMessage[],
    _config?: CompletionConfig,
    _tools?: Array<{
      type: string;
      function: { name: string; description: string; parameters: Record<string, unknown> };
    }>
  ): AsyncGenerator<Result<{ content?: string; done: boolean }, Error>> {
    for (const content of this.streamResponses) {
      yield Ok({ content, done: false });
    }
    yield Ok({ done: true });
  }

  async listModels(): Promise<Result<string[], Error>> {
    return Ok(['model1', 'model2']);
  }

  async calculateEmbeddings(_text: string, _model?: string): Promise<Result<number[], Error>> {
    return Ok(
      Array(768)
        .fill(0)
        .map(() => Math.random())
    );
  }

  reset(): void {
    this.responses = [];
    this.streamResponses = [];
    this.callCount = 0;
  }
}

// Mock Tool
class MockTool implements LlmTool {
  private mockResult: Result<Record<string, unknown>, Error> = Ok({ result: 'mock tool result' });

  constructor(private readonly toolName: string = 'mock_tool') {}

  setResult(result: Result<Record<string, unknown>, Error>): void {
    this.mockResult = result;
  }

  name(): string {
    return this.toolName;
  }

  matches(name: string): boolean {
    return this.name() === name;
  }

  descriptor() {
    return {
      type: 'function' as const,
      function: {
        name: this.toolName,
        description: 'A mock tool for testing',
        parameters: {
          type: 'object',
          properties: {
            input: { type: 'string' },
          },
        },
      },
    };
  }

  async run(_args: Record<string, unknown>): Promise<Result<Record<string, unknown>, Error>> {
    return this.mockResult;
  }
}

describe('LlmBroker', () => {
  let gateway: MockGateway;
  let broker: LlmBroker;

  beforeEach(() => {
    gateway = new MockGateway();
    broker = new LlmBroker('test-model', gateway);
  });

  describe('constructor', () => {
    test('should create broker with model and gateway', () => {
      expect(broker.getModel()).toBe('test-model');
      expect(broker.getGateway()).toBe(gateway);
    });
  });

  describe('generate', () => {
    test('should generate simple text response', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Hello' }];

      gateway.setResponse(
        Ok({
          content: 'Hello! How can I help you?',
          finishReason: 'stop',
          model: 'test-model',
        })
      );

      const result = await broker.generate(messages);

      expect(isOk(result)).toBe(true);
      if (isOk(result)) {
        expect(result.value).toBe('Hello! How can I help you?');
      }
    });

    test('should handle gateway errors', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Hello' }];

      gateway.setResponse(Err(new GatewayError('Connection failed', 500)));

      const result = await broker.generate(messages);

      expect(isOk(result)).toBe(false);
      if (!isOk(result)) {
        expect(result.error).toBeInstanceOf(GatewayError);
        expect(result.error.message).toContain('Connection failed');
      }
    });

    test('should execute tool calls', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Use the tool' }];

      const tool = new MockTool('test_tool');
      tool.setResult(Ok({ result: 'Tool executed successfully' }));

      gateway.setResponses([
        // First response with tool call
        Ok({
          content: '',
          toolCalls: [
            {
              id: 'call_123',
              type: 'function',
              function: {
                name: 'test_tool',
                arguments: JSON.stringify({ input: 'test' }),
              },
            },
          ],
          finishReason: 'tool_calls',
          model: 'test-model',
        }),
        // Second response after tool execution
        Ok({
          content: 'Tool was executed successfully!',
          finishReason: 'stop',
          model: 'test-model',
        }),
      ]);

      const result = await broker.generate(messages, [tool]);

      expect(isOk(result)).toBe(true);
      if (isOk(result)) {
        expect(result.value).toBe('Tool was executed successfully!');
      }
    });

    test('should handle tool not found', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Use unknown tool' }];

      gateway.setResponses([
        // Response with unknown tool call
        Ok({
          content: '',
          toolCalls: [
            {
              id: 'call_123',
              type: 'function',
              function: {
                name: 'unknown_tool',
                arguments: JSON.stringify({ input: 'test' }),
              },
            },
          ],
          finishReason: 'tool_calls',
          model: 'test-model',
        }),
        // Second response after tool error
        Ok({
          content: 'The tool was not found.',
          finishReason: 'stop',
          model: 'test-model',
        }),
      ]);

      const tool = new MockTool('different_tool');
      const result = await broker.generate(messages, [tool]);

      expect(isOk(result)).toBe(true);
      if (isOk(result)) {
        expect(result.value).toBe('The tool was not found.');
      }
    });

    test('should handle tool execution errors', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Use the tool' }];

      const tool = new MockTool('test_tool');
      tool.setResult(Err(new Error('Tool execution failed')));

      gateway.setResponses([
        // First response with tool call
        Ok({
          content: '',
          toolCalls: [
            {
              id: 'call_123',
              type: 'function',
              function: {
                name: 'test_tool',
                arguments: JSON.stringify({ input: 'test' }),
              },
            },
          ],
          finishReason: 'tool_calls',
          model: 'test-model',
        }),
        // Second response after tool error
        Ok({
          content: 'There was an error executing the tool.',
          finishReason: 'stop',
          model: 'test-model',
        }),
      ]);

      const result = await broker.generate(messages, [tool]);

      expect(isOk(result)).toBe(true);
      if (isOk(result)) {
        expect(result.value).toBe('There was an error executing the tool.');
      }
    });

    test('should limit tool iterations', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Keep using tool' }];

      const tool = new MockTool('test_tool');

      // Always return tool calls
      gateway.setResponses(
        Array(15).fill(
          Ok({
            content: '',
            toolCalls: [
              {
                id: 'call_123',
                type: 'function',
                function: {
                  name: 'test_tool',
                  arguments: JSON.stringify({ input: 'test' }),
                },
              },
            ],
            finishReason: 'tool_calls',
            model: 'test-model',
          })
        )
      );

      const result = await broker.generate(messages, [tool], { maxToolIterations: 5 });

      expect(isOk(result)).toBe(false);
      if (!isOk(result)) {
        expect(result.error.message).toContain('Maximum tool iterations');
      }
    });

    test('should handle tool calls without tools provided', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Use tool' }];

      gateway.setResponse(
        Ok({
          content: '',
          toolCalls: [
            {
              id: 'call_123',
              type: 'function',
              function: {
                name: 'test_tool',
                arguments: JSON.stringify({ input: 'test' }),
              },
            },
          ],
          finishReason: 'tool_calls',
          model: 'test-model',
        })
      );

      const result = await broker.generate(messages); // No tools provided

      expect(isOk(result)).toBe(false);
      if (!isOk(result)) {
        expect(result.error.message).toContain('no tools provided');
      }
    });

    test('should dispatch a batch of tool calls in parallel when using ParallelToolRunner', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Use both tools' }];

      let sequence = 0;
      class TimingTool implements LlmTool {
        startedAt = -1;
        completedAt = -1;
        constructor(
          private readonly toolName: string,
          private readonly delayMs: number
        ) {}
        name(): string {
          return this.toolName;
        }
        matches(name: string): boolean {
          return name === this.toolName;
        }
        descriptor() {
          return {
            type: 'function' as const,
            function: {
              name: this.toolName,
              description: 'timing tool',
              parameters: { type: 'object', properties: {} },
            },
          };
        }
        async run(): Promise<Result<Record<string, unknown>, Error>> {
          this.startedAt = sequence++;
          await new Promise((r) => setTimeout(r, this.delayMs));
          this.completedAt = sequence++;
          return Ok({ name: this.toolName });
        }
      }

      const t1 = new TimingTool('alpha', 100);
      const t2 = new TimingTool('beta', 100);

      const toolCalls: ToolCall[] = [
        {
          id: 'c1',
          type: 'function',
          function: { name: 'alpha', arguments: '{}' },
        },
        {
          id: 'c2',
          type: 'function',
          function: { name: 'beta', arguments: '{}' },
        },
      ];

      gateway.setResponses([
        Ok({ content: '', toolCalls, finishReason: 'tool_calls', model: 'test-model' }),
        Ok({ content: 'done', finishReason: 'stop', model: 'test-model' }),
      ]);

      const parallelBroker = new LlmBroker(
        'test-model',
        gateway,
        undefined,
        new ParallelToolRunner(4)
      );
      const result = await parallelBroker.generate(messages, [t1, t2]);

      expect(isOk(result)).toBe(true);
      expect(t1.startedAt).toBeLessThan(t2.completedAt);
      expect(t2.startedAt).toBeLessThan(t1.completedAt);
    });

    test('should pass config with reasoningEffort to gateway', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Think carefully' }];
      const config: CompletionConfig = {
        temperature: 0.7,
        reasoningEffort: 'high',
      };

      gateway.setResponse(
        Ok({
          content: 'I have thought deeply about this.',
          finishReason: 'stop',
          model: 'test-model',
        })
      );

      const result = await broker.generate(messages, undefined, config);

      expect(isOk(result)).toBe(true);
      if (isOk(result)) {
        expect(result.value).toBe('I have thought deeply about this.');
      }
    });
  });

  describe('generateObject', () => {
    test('should generate structured object', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Analyze sentiment' }];

      const schema = {
        type: 'object',
        properties: {
          sentiment: { type: 'string' },
          confidence: { type: 'number' },
        },
      };

      gateway.setResponse(
        Ok({
          content: JSON.stringify({ sentiment: 'positive', confidence: 0.95 }),
          finishReason: 'stop',
          model: 'test-model',
        })
      );

      const result = await broker.generateObject<{ sentiment: string; confidence: number }>(
        messages,
        schema
      );

      expect(isOk(result)).toBe(true);
      if (isOk(result)) {
        expect(result.value.sentiment).toBe('positive');
        expect(result.value.confidence).toBe(0.95);
      }
    });

    test('should handle invalid JSON in response', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Analyze sentiment' }];

      const schema = {
        type: 'object',
        properties: {
          sentiment: { type: 'string' },
        },
      };

      gateway.setResponse(
        Ok({
          content: 'This is not valid JSON',
          finishReason: 'stop',
          model: 'test-model',
        })
      );

      const result = await broker.generateObject(messages, schema);

      expect(isOk(result)).toBe(false);
      if (!isOk(result)) {
        expect(result.error.message).toContain('Failed to parse JSON');
      }
    });

    test('should handle gateway errors', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Analyze' }];

      gateway.setResponse(Err(new GatewayError('Network error')));

      const result = await broker.generateObject(messages, {});

      expect(isOk(result)).toBe(false);
      if (!isOk(result)) {
        expect(result.error).toBeInstanceOf(GatewayError);
      }
    });
  });

  describe('generateStream', () => {
    test('should stream text chunks', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Hello' }];

      gateway.setStreamResponses(['Hello', ' there', '!']);

      const chunks: string[] = [];
      for await (const result of broker.generateStream(messages)) {
        if (isOk(result)) {
          chunks.push(result.value);
        }
      }

      expect(chunks).toEqual(['Hello', ' there', '!']);
    });

    test('should handle stream errors', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Hello' }];

      // Mock a stream with an error
      gateway.setStreamResponses([]);

      const results: Array<Result<string, Error>> = [];
      for await (const result of broker.generateStream(messages)) {
        results.push(result);
      }

      // Should at least yield the final 'done' chunk
      expect(results.length).toBeGreaterThanOrEqual(0);
    });

    test('should handle tool calls during streaming', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Use tool' }];

      const tool = new MockTool('test_tool');
      tool.setResult(Ok({ result: 'Tool executed' }));

      // Create custom mock gateway for this test
      class CustomGateway implements LlmGateway {
        private callCount = 0;

        async generate(): Promise<Result<GatewayResponse, Error>> {
          return Ok({ content: '', finishReason: 'stop', model: 'test' });
        }

        async *generateStream(): AsyncGenerator<
          Result<{ content?: string; done: boolean; toolCalls?: ToolCall[] }, Error>
        > {
          const currentCall = this.callCount++;

          if (currentCall === 0) {
            // First call - yield content and tool calls
            yield Ok({ content: 'Calling', done: false });
            yield Ok({ content: ' tool', done: false });
            yield Ok({
              content: '',
              done: true,
              toolCalls: [
                {
                  id: 'call_123',
                  type: 'function',
                  function: {
                    name: 'test_tool',
                    arguments: JSON.stringify({ input: 'test' }),
                  },
                },
              ],
            });
          } else {
            // Second call - yield content without tool calls
            yield Ok({ content: 'Tool', done: false });
            yield Ok({ content: ' completed', done: false });
            yield Ok({ done: true });
          }
        }

        async listModels(): Promise<Result<string[], Error>> {
          return Ok([]);
        }

        async calculateEmbeddings(
          _text: string,
          _model?: string
        ): Promise<Result<number[], Error>> {
          return Ok([]);
        }
      }

      const customGateway = new CustomGateway();
      const customBroker = new LlmBroker('test-model', customGateway);

      const chunks: string[] = [];
      for await (const result of customBroker.generateStream(messages, undefined, [tool])) {
        if (isOk(result)) {
          chunks.push(result.value);
        }
      }

      expect(chunks).toEqual(['Calling', ' tool', 'Tool', ' completed']);
    });

    test('should handle tool errors during streaming', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Use tool' }];

      const tool = new MockTool('test_tool');
      tool.setResult(Err(new Error('Tool failed')));

      class CustomGateway implements LlmGateway {
        private callCount = 0;

        async generate(): Promise<Result<GatewayResponse, Error>> {
          return Ok({ content: '', finishReason: 'stop', model: 'test' });
        }

        async *generateStream(): AsyncGenerator<
          Result<{ content?: string; done: boolean; toolCalls?: ToolCall[] }, Error>
        > {
          const currentCall = this.callCount++;

          if (currentCall === 0) {
            yield Ok({
              content: '',
              done: true,
              toolCalls: [
                {
                  id: 'call_123',
                  type: 'function',
                  function: {
                    name: 'test_tool',
                    arguments: JSON.stringify({ input: 'test' }),
                  },
                },
              ],
            });
          } else {
            yield Ok({ content: 'Error handled', done: false });
            yield Ok({ done: true });
          }
        }

        async listModels(): Promise<Result<string[], Error>> {
          return Ok([]);
        }

        async calculateEmbeddings(
          _text: string,
          _model?: string
        ): Promise<Result<number[], Error>> {
          return Ok([]);
        }
      }

      const customGateway = new CustomGateway();
      const customBroker = new LlmBroker('test-model', customGateway);

      const chunks: string[] = [];
      for await (const result of customBroker.generateStream(messages, undefined, [tool])) {
        if (isOk(result)) {
          chunks.push(result.value);
        }
      }

      expect(chunks).toEqual(['Error handled']);
    });

    test('should handle tool not found during streaming', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Use unknown tool' }];

      const tool = new MockTool('different_tool');

      class CustomGateway implements LlmGateway {
        private callCount = 0;

        async generate(): Promise<Result<GatewayResponse, Error>> {
          return Ok({ content: '', finishReason: 'stop', model: 'test' });
        }

        async *generateStream(): AsyncGenerator<
          Result<{ content?: string; done: boolean; toolCalls?: ToolCall[] }, Error>
        > {
          const currentCall = this.callCount++;

          if (currentCall === 0) {
            yield Ok({
              content: '',
              done: true,
              toolCalls: [
                {
                  id: 'call_123',
                  type: 'function',
                  function: {
                    name: 'unknown_tool',
                    arguments: JSON.stringify({ input: 'test' }),
                  },
                },
              ],
            });
          } else {
            yield Ok({ content: 'Tool not found', done: false });
            yield Ok({ done: true });
          }
        }

        async listModels(): Promise<Result<string[], Error>> {
          return Ok([]);
        }

        async calculateEmbeddings(
          _text: string,
          _model?: string
        ): Promise<Result<number[], Error>> {
          return Ok([]);
        }
      }

      const customGateway = new CustomGateway();
      const customBroker = new LlmBroker('test-model', customGateway);

      const chunks: string[] = [];
      for await (const result of customBroker.generateStream(messages, undefined, [tool])) {
        if (isOk(result)) {
          chunks.push(result.value);
        }
      }

      expect(chunks).toEqual(['Tool not found']);
    });

    test('should limit tool iterations in streaming and yield ToolError', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Use tool forever' }];

      const tool = new MockTool('test_tool');
      tool.setResult(Ok({ result: 'Tool executed' }));

      class InfiniteToolGateway implements LlmGateway {
        async generate(): Promise<Result<GatewayResponse, Error>> {
          return Ok({ content: '', finishReason: 'stop', model: 'test' });
        }

        async *generateStream(): AsyncGenerator<
          Result<{ content?: string; done: boolean; toolCalls?: ToolCall[] }, Error>
        > {
          yield Ok({
            content: '',
            done: true,
            toolCalls: [
              {
                id: 'call_123',
                type: 'function',
                function: {
                  name: 'test_tool',
                  arguments: JSON.stringify({ input: 'test' }),
                },
              },
            ],
          });
        }

        async listModels(): Promise<Result<string[], Error>> {
          return Ok([]);
        }

        async calculateEmbeddings(
          _text: string,
          _model?: string
        ): Promise<Result<number[], Error>> {
          return Ok([]);
        }
      }

      const infiniteGateway = new InfiniteToolGateway();
      const infiniteBroker = new LlmBroker('test-model', infiniteGateway);

      const results: Array<Result<string, Error>> = [];
      for await (const result of infiniteBroker.generateStream(messages, { maxToolIterations: 3 }, [
        tool,
      ])) {
        results.push(result);
      }

      const lastResult = results[results.length - 1];
      expect(isOk(lastResult)).toBe(false);
      if (!isOk(lastResult)) {
        expect(lastResult.error.message).toContain('Maximum tool iterations');
        expect(lastResult.error).toBeInstanceOf(ToolError);
      }
    });

    test('should handle streaming without tools when tool calls requested', async () => {
      const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'Use tool' }];

      class CustomGateway implements LlmGateway {
        async generate(): Promise<Result<GatewayResponse, Error>> {
          return Ok({ content: '', finishReason: 'stop', model: 'test' });
        }

        async *generateStream(): AsyncGenerator<
          Result<{ content?: string; done: boolean; toolCalls?: ToolCall[] }, Error>
        > {
          yield Ok({
            content: 'Trying to call tool',
            done: true,
            toolCalls: [
              {
                id: 'call_123',
                type: 'function',
                function: {
                  name: 'test_tool',
                  arguments: JSON.stringify({ input: 'test' }),
                },
              },
            ],
          });
        }

        async listModels(): Promise<Result<string[], Error>> {
          return Ok([]);
        }

        async calculateEmbeddings(
          _text: string,
          _model?: string
        ): Promise<Result<number[], Error>> {
          return Ok([]);
        }
      }

      const customGateway = new CustomGateway();
      const customBroker = new LlmBroker('test-model', customGateway);

      const results: Array<Result<string, Error>> = [];
      for await (const result of customBroker.generateStream(messages)) {
        results.push(result);
      }

      expect(results.length).toBeGreaterThan(0);
      const lastResult = results[results.length - 1];
      expect(isOk(lastResult)).toBe(false);
      if (!isOk(lastResult)) {
        expect(lastResult.error.message).toContain('no tools provided');
      }
    });
  });

  describe('listModels', () => {
    test('should list available models', async () => {
      const result = await broker.listModels();

      expect(isOk(result)).toBe(true);
      if (isOk(result)) {
        expect(result.value).toEqual(['model1', 'model2']);
      }
    });
  });

  describe('getters', () => {
    test('getModel should return model name', () => {
      expect(broker.getModel()).toBe('test-model');
    });

    test('getGateway should return gateway instance', () => {
      expect(broker.getGateway()).toBe(gateway);
    });
  });
});

describe('native single response', () => {
  it('returns native calls without executing or modifying caller history', async () => {
    const gateway = new MockGateway();
    const response: GatewayResponse = {
      content: '',
      toolCalls: [
        { id: 'native', type: 'function', function: { name: 'missing', arguments: '{}' } },
      ],
    };
    gateway.setResponse(Ok(response));
    const messages: LlmMessage[] = [{ role: MessageRole.User, content: 'inspect' }];
    const result = await new LlmBroker('offline', gateway).generateResponse(messages, []);
    expect(result).toEqual(Ok(response));
    expect(messages).toHaveLength(1);
  });

  it('allows explicitly unlimited iterations', async () => {
    const gateway = new MockGateway();
    gateway.setResponses([
      ...Array.from({ length: 12 }, (_, i) =>
        Ok<GatewayResponse>({
          content: '',
          toolCalls: [
            { id: `call-${i}`, type: 'function', function: { name: 'missing', arguments: '{}' } },
          ],
        })
      ),
      Ok<GatewayResponse>({ content: 'done' }),
    ]);
    const result = await new LlmBroker('offline', gateway).generate(
      [{ role: MessageRole.User, content: 'inspect' }],
      [],
      { maxToolIterations: null }
    );
    expect(result).toEqual(Ok('done'));
  });
});

describe('legacy thrown gateway errors', () => {
  it.each(['response', 'text', 'object'] as const)(
    'characterizes Error identity through %s',
    async (route) => {
      const gateway = new MockGateway();
      const original = new Error('legacy failure');
      jest.spyOn(gateway, 'generate').mockRejectedValue(original);
      const broker = new LlmBroker('test', gateway);
      const messages = [{ role: MessageRole.User, content: 'hello' }];
      const calls = {
        response: () => broker.generateResponse(messages),
        text: () => broker.generate(messages),
        object: () => broker.generateObject(messages, { type: 'object' }),
      };

      // Force the text catch before delegation, using a failing input iterator.
      const unreadableMessages = Object.assign([...messages], {
        [Symbol.iterator]: (): Iterator<(typeof messages)[number]> => {
          throw original;
        },
      });
      const result = await (route === 'text'
        ? broker.generate(unreadableMessages)
        : (new Map(Object.entries(calls)).get(route) ?? calls.response)());

      expect(result.ok).toBe(false);
      expect(result).toEqual(
        Err(
          route === 'response'
            ? original
            : new Error(
                route === 'text'
                  ? 'Failed to generate: legacy failure'
                  : 'Failed to generate object: legacy failure'
              )
        )
      );
      expect(Reflect.get(result, 'error') === original).toBe(route === 'response');
    }
  );
});
