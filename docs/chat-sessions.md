# Tutorial: Building Chatbots

## Why Use Chat Sessions?

When working with Large Language Models (LLMs), simple text generation is useful for one-off interactions, but many applications require ongoing conversations where the model remembers previous exchanges. This is where chat sessions come in.

Chat sessions are essential when you need to:

- Build conversational agents or chatbots
- Maintain context across multiple user interactions
- Create applications where the LLM needs to remember previous information
- Develop more natural and coherent conversational experiences

## When to Apply This Approach

Use chat sessions when:

- Your application requires multi-turn conversations
- You need the LLM to reference information from earlier in the conversation
- You want to create a more interactive and engaging user experience

## The Key Difference: Expanding Context

The fundamental difference between simple text generation and chat sessions is the **expanding context**. With each new message in a chat session:

1. The message is added to the conversation history
2. All previous messages (within token limits) are sent to the LLM with each new query
3. The LLM can reference and build upon earlier parts of the conversation

## Getting Started

Let's walk through a simple example of building a chatbot using Mojentic's `ChatSession`.

### Basic Implementation

Here's the simplest way to create a chat session with Mojentic:

```typescript
import { ChatSession, LlmBroker, OllamaGateway } from 'mojentic';
import * as readline from 'readline';

async function main() {
  // 1. Create an LLM broker
  const gateway = new OllamaGateway();
  const broker = new LlmBroker('qwen3:32b', gateway);

  // 2. Initialize a chat session
  const session = new ChatSession(broker);

  // 3. Simple interactive loop
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  console.log("Chatbot started. Type 'exit' to quit.");

  const ask = () => {
    rl.question('Query: ', async (query) => {
      if (query.trim() === 'exit') {
        rl.close();
        return;
      }

      const response = await session.send(query);
      console.log(response);
      ask();
    });
  };

  ask();
}

main();
```

This code creates an interactive chatbot that maintains context across multiple exchanges.

## Step-by-Step Explanation

### 1. Initialize the Broker

```typescript
const gateway = new OllamaGateway();
const broker = new LlmBroker('qwen3:32b', gateway);
```

The `LlmBroker` is the central component that handles communication with the LLM provider (in this case, Ollama).

### 2. Start the Session

```typescript
const session = new ChatSession(broker);
```

`ChatSession` holds the state of the conversation. By default, it manages the message history and ensures it fits within the model's context window.

Set `temperature` in the session configuration, for example
`new ChatSession(broker, { temperature: 0 })`. Both `send` and `sendStream`
preserve this value through tool follow-ups and recovery resends. When you omit
it, the session sends no temperature, and the provider uses its own default.
Some reasoning models, such as `gpt-6.2-sol`, reject a temperature.

### 3. Send Messages

```typescript
const response = await session.send(query);
```

When you send a message:
1. It's added to the history.
2. The full history is sent to the LLM.
3. The LLM's response is added to the history.
4. The response text is returned.

## Customizing Your Chat Session

You can customize the session with a system prompt or tools.

### System Prompt

The system prompt sets the behavior of the assistant.

```typescript
const session = new ChatSession(broker, {
  systemPrompt: "You are a helpful AI assistant specialized in TypeScript programming."
});
```

### Adding Tools

You can enhance your chatbot by providing tools that the LLM can use.

```typescript
import { DateResolverTool } from 'mojentic';

const session = new ChatSession(broker, {
  tools: [new DateResolverTool()]
});

// The LLM can now use the date tool in conversations
const response = await session.send("What day of the week is July 4th, 2025?");
console.log(response);
```

## OpenAI reasoning across turns

By default, a session keeps the text of each answer only. With OpenAI's Responses API, the model's reasoning is then gone at the next user turn. To keep it, set `retainReasoning`:

```typescript
import { ChatSession, LlmBroker, OpenAIGateway } from 'mojentic';

const broker = new LlmBroker('gpt-6.2-sol', new OpenAIGateway());
const session = new ChatSession(broker, { retainReasoning: true });
```

The session then keeps each whole turn: the encrypted reasoning, the tool calls and the tool results. The next requests are longer and use more input tokens.

Reasoning is tied to everything before it. The session removes its oldest messages when the history is larger than `maxContext`. OpenAI then discards the reasoning that follows the removed message, and the answer is still successful. A changed system prompt or model has the same effect. If the reasoning is important, set a `maxContext` that is large enough for the conversation.

The size that the session compares with `maxContext` includes message text and tool calls. It does not include encrypted reasoning, because a local tokenizer cannot count it.

Inside one turn, the broker always returns the reasoning to the model, whatever this setting is. With Chat Completions, `retainReasoning` fails before the request. On Ollama and oMLX, the setting keeps the model's `thinking`. See [OpenAI](openai.md#reasoning-between-requests).

## Streaming Responses

For a better user experience with longer responses, you can stream the LLM's reply as it's generated:

```typescript
for await (const chunk of session.sendStream('Tell me a story')) {
  process.stdout.write(chunk);
}
console.log(); // Newline after streaming completes
```

The `sendStream()` method works just like `send()` for conversation management — it adds the user message to history before streaming, and records the full assembled response after the stream is consumed. Tools are handled transparently through the broker's recursive streaming.

## Summary

In this tutorial, we've learned how to:
1.  Initialize a `ChatSession` with an `LlmBroker`.
2.  Create an interactive loop to chat with the model.
3.  Customize the session with system prompts and tools.

By leveraging chat sessions, you can create engaging conversational experiences that maintain context across multiple interactions.

## Opt-in non-streaming recovery

See [completion recovery](/completion-recovery) for policy configuration, structured
failures, admission, cancellation, and provider limits. Both `send` and
`sendStream` accept an optional recovery policy.

## Opt-in streaming recovery

Pass a `RecoveryOptions` policy as the optional second argument. Existing
`sendStream(query)` calls continue to yield content strings with their original
behavior. The application supplies admission when a failed attempt may still be
running remotely.

```typescript
import { RecoveryError, RecoveryOptions } from 'mojentic';

const recovery: RecoveryOptions = {
  maxAttempts: 3,
  signal: controller.signal,
  admit: async ({ failure, signal }) => harness.checkRecoveryAdmission(failure, signal),
};
try {
  for await (const chunk of session.sendStream('Continue our conversation', recovery)) {
    process.stdout.write(chunk);
  }
} catch (error) {
  if (error instanceof RecoveryError) console.error(error.outcome);
  else throw error;
}
```

`controller` and `harness` above are application-owned cancellation and admission.
Completed tool history survives a later completion failure; incomplete assistant
text does not. Streaming sizes tool history only after successful consumption,
so a failed stream has not yet recalculated those token counts. Supported history
is preserved. See the
[recovery migration guide](./completion-recovery.md#session-streaming-migration)
for cancellation ownership, progress counters and context behavior.
