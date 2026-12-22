/**
 * OpenAI Responses API: a tool call in two rounds
 *
 * The second lookup needs the result of the first, so the model calls the tool in two rounds and
 * then answers. The example does this twice: first with an ordinary call, then with a stream. It
 * prints the token usage of every request. When the model reasons, its reasoning goes back to the
 * API in each later round, and the gateway logs a warning if the API did not use it.
 *
 * This example calls the live API and uses tokens.
 *
 * Run with: OPENAI_API_KEY="sk-..." npm run example:openai-responses -- gpt-6.2-sol
 */

import {
  BaseTool,
  type CompletionConfig,
  type CompletionEvidence,
  type GatewayResponse,
  LlmBroker,
  type LlmMessage,
  Message,
  Ok,
  OpenAIGateway,
  type Result,
  type StreamChunk,
  type ToolArgs,
  type ToolDescriptor,
  type ToolResult,
  unwrap,
} from '../src';

class LookupBalanceTool extends BaseTool {
  async run(args: ToolArgs): Promise<Result<ToolResult, Error>> {
    const account = Number(args.account);
    const balance = (account * 7919) % 1000;
    console.log(`  tool: lookup_balance(${account}) = ${balance}`);
    return Ok({ balance });
  }

  descriptor(): ToolDescriptor {
    return {
      type: 'function',
      function: {
        name: 'lookup_balance',
        description: 'Return the balance in cents for an account number',
        parameters: {
          type: 'object',
          properties: { account: { type: 'integer' } },
          required: ['account'],
        },
      },
    };
  }
}

function report(finishReason?: string | null, metadata?: CompletionEvidence['metadata']): void {
  const usage = metadata?.usage as
    | {
        input_tokens: number;
        output_tokens: number;
        output_tokens_details?: { reasoning_tokens?: number };
      }
    | undefined;
  const reasoning = usage?.output_tokens_details?.reasoning_tokens ?? 'unknown';
  console.log(
    `  ${finishReason}: ${usage?.input_tokens} input, ` +
      `${usage?.output_tokens} output (${reasoning} reasoning)`
  );
}

/** Prints what each request used. */
class ReportingGateway extends OpenAIGateway {
  override async generate(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: ToolDescriptor[]
  ): Promise<Result<GatewayResponse, Error>> {
    const result = await super.generate(model, messages, config, tools);
    if (result.ok) report(result.value.finishReason, result.value.metadata);
    return result;
  }

  override async *generateStream(
    model: string,
    messages: LlmMessage[],
    config?: CompletionConfig,
    tools?: ToolDescriptor[]
  ): AsyncGenerator<Result<StreamChunk, Error>> {
    for await (const result of super.generateStream(model, messages, config, tools)) {
      if (result.ok && result.value.done)
        report(result.value.finishReason, result.value.evidence?.metadata);
      yield result;
    }
  }
}

async function main(model: string): Promise<void> {
  const broker = new LlmBroker(model, new ReportingGateway());
  const tools = [new LookupBalanceTool()];
  const config: CompletionConfig = { maxTokens: 2000, reasoningEffort: 'medium' };
  const messages = [
    Message.user(
      'Account numbers are primes. Look up the account whose number is the third prime after ' +
        '1000. Then look up the account whose number is the next prime after that balance. ' +
        'Make one lookup at a time, and report both balances in one sentence.'
    ),
  ];

  console.log(`Ordinary call with ${model}`);
  console.log(`  answer: ${unwrap(await broker.generate(messages, tools, config))}`);

  console.log(`Stream with ${model}`);
  let answer = '';
  for await (const chunk of broker.generateStream(messages, config, tools)) answer += unwrap(chunk);
  console.log(`  answer: ${answer}`);
}

const [model] = process.argv.slice(2);
if (model === undefined) {
  console.error('Usage: npm run example:openai-responses -- <model>');
  process.exitCode = 1;
} else {
  main(model).catch((error: unknown) => {
    console.error('Failed:', error);
    process.exitCode = 1;
  });
}
