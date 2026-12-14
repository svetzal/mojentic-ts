/**
 * A provider's own output items, kept so that the next request can return them unchanged.
 */

import { inspect } from 'node:util';
import type { LlmMessage } from './models';

/** The format name of items from OpenAI's Responses API. */
export const OPENAI_RESPONSES_ITEMS = 'openai_responses';

/**
 * Output items in one provider's format. They are opaque: do not read, change or reorder them.
 *
 * Reasoning models return encrypted reasoning here. A gateway sends the items back only when `api`
 * names its own format, and they then take the place of the message's content and tool calls.
 * `console.log` and `util.inspect` show the number of items only. `JSON.stringify` keeps the
 * items, so that a stored conversation stays usable.
 */
export interface NativeItems {
  /** The format, for example `openai_responses`. */
  readonly api: string;
  /** The model that the request named. */
  readonly model: string;
  /** The provider's items, unchanged and in order. */
  readonly items: readonly unknown[];
}

/** Build native items that hide their content from default formatting. */
export function createNativeItems(
  api: string,
  model: string,
  items: readonly unknown[]
): NativeItems {
  return Object.defineProperty({ api, model, items }, inspect.custom, {
    value: () => `NativeItems { api: '${api}', model: '${model}', items: ${items.length} hidden }`,
  });
}

/** The same message without its native items. */
export function withoutNativeItems<T extends LlmMessage>(message: T): T {
  const copy = { ...message };
  delete copy.nativeItems;
  return copy;
}
