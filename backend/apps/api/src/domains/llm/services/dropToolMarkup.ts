import type { ChatResponse } from 'ollama';

import {
  type DriverChatResponse,
  extractEmbeddedToolCalls,
  hasToolMarkup,
  stripToolMarkup,
} from './OpenAiCompatChatDriver';

const OPENERS = ['<tool_call', '<toolcall', '<function='];

/** Where text that is, or may still become, tool-call markup starts. The text's length when none does. */
function markupStart(text: string): number {
  if (hasToolMarkup(text)) {
    return text.search(/<tool_?call\b|<function=/i);
  }

  const last = text.lastIndexOf('<');
  const tail = text.slice(last).toLowerCase();

  return last >= 0 && OPENERS.some((opener) => opener.startsWith(tail)) ? last : text.length;
}

/**
 * A native Ollama stream for a round that offers no tools, with the tool-call markup the model
 * writes into its text taken out and named in `discardedToolCalls`: what the OpenAI-compatible
 * driver does for `discardToolMarkup`.
 *
 * Ollama parses a call whether or not tools were offered, but not every server that speaks its
 * protocol does. Lemonade's `/api/chat` hands it over as text. The chat then ended on a raw
 * `<tool_call>` block that counted as the answer, so the round was never asked again.
 *
 * The answer still streams. Only text from a possible opener on is held back until it is clear
 * what it is.
 */
export async function* dropToolMarkup(
  stream: AsyncIterable<ChatResponse>,
): AsyncGenerator<DriverChatResponse> {
  let written = '';
  let held = '';

  for await (const chunk of stream) {
    written += chunk.message.content;
    held += chunk.message.content;

    let shown: string;

    if (chunk.done) {
      shown = hasToolMarkup(held) ? stripToolMarkup(held) : held;
      held = '';
    } else {
      const start = markupStart(held);

      shown = held.slice(0, start);
      held = held.slice(start);
    }

    const discarded = chunk.done ? extractEmbeddedToolCalls(written).toolCalls : [];

    yield {
      ...chunk,
      message: { ...chunk.message, content: shown },
      ...(discarded.length > 0 && { discardedToolCalls: discarded }),
    };
  }
}
