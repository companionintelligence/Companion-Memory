import type { ChatResponse } from 'ollama';

import { dropToolMarkup } from '../dropToolMarkup';

const CALL =
  '<tool_call>\n<function=knowledge_search>\n<parameter=query>\nOslo\n</parameter>\n</function>\n</tool_call>';

async function run(pieces: string[]) {
  async function* stream() {
    for (const content of pieces) {
      yield { message: { role: 'assistant', content }, done: false } as ChatResponse;
    }

    yield {
      message: { role: 'assistant', content: '' },
      done: true,
      done_reason: 'stop',
      eval_count: 7,
    } as ChatResponse;
  }

  const chunks = [];

  for await (const chunk of dropToolMarkup(stream())) {
    chunks.push(chunk);
  }

  return {
    shown: chunks.map((chunk) => chunk.message.content),
    last: chunks[chunks.length - 1],
  };
}

describe('dropToolMarkup', () => {
  it('takes a call written as text out of the reply and names it, however it is cut into chunks', async () => {
    for (const size of [1, 7, 1000]) {
      const text = `Let me check Oslo too.\n\n${CALL}`;
      const { shown, last } = await run(text.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')) ?? []);

      expect(shown.join('').trim()).toBe('Let me check Oslo too.');
      expect(last.discardedToolCalls).toEqual([
        { function: { name: 'knowledge_search', arguments: { query: 'Oslo' } } },
      ]);
      expect(last).toMatchObject({ done: true, done_reason: 'stop', eval_count: 7 });
    }
  });

  it('streams an answer as it comes, angle brackets included', async () => {
    const pieces = ['Oslo <', '3 days, a <b', '>tool</b> and <tool', 'box>', ' done <'];
    const { shown, last } = await run(pieces);

    expect(shown).toEqual(['Oslo ', '<3 days, a <b', '>tool</b> and ', '<toolbox>', ' done ', '<']);
    expect(last).not.toHaveProperty('discardedToolCalls');
  });
});
