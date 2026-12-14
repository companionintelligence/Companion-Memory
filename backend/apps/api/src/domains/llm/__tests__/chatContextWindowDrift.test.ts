import { readFileSync } from 'fs';
import path from 'path';

import { NUM_CTX_ENV_VAR, resolveContextBudget } from '../contextBudget';
import { CHAT_CONTEXT_LADDER } from '../residency/footprint';

/**
 * The summary service loads the chat model too, from another app in another
 * language. It names the window with a constant of its own:
 * `CHAT_CONTEXT_TOKENS` in ci.summary.config. Ollama reloads a model to change
 * its window but only once nothing is running on it. If that constant and the
 * window chat asks for with its tools ever differ, summaries and chat turns
 * reload the model for each other while chat waits for summaries to finish.
 * Nothing links the two files at build time, so read the one the sidecar ships
 * and compare.
 */
const SUMMARY_CONFIG = '../../../../../summary/src/ci/summary/config.py';

function summaryConstant(name: string): string {
  const source = readFileSync(path.resolve(__dirname, SUMMARY_CONFIG), 'utf8');
  const match = new RegExp(`^${name} = (.+)$`, 'm').exec(source);

  if (!match) {
    throw new Error(`${name} is not assigned at the top level of ${SUMMARY_CONFIG}`);
  }

  return match[1].trim();
}

/** About 9,200 tokens: what chat's tool definitions took when the summary's window was fixed. */
const TOOL_DEFINITION_BYTES = 36_836;

describe('the chat model window the summary service asks for', () => {
  const summaryWindow = Number(summaryConstant('CHAT_CONTEXT_TOKENS'));

  it('is the top rung of the chat context ladder', () => {
    expect(summaryWindow).toBe(Math.max(...CHAT_CONTEXT_LADDER));
  });

  it.each(CHAT_CONTEXT_LADDER)(
    'is the window chat asks for with its tools when the planner offers %i',
    (planned) => {
      const budget = resolveContextBudget({
        env: {},
        measuredContextTokens: planned,
        toolDefinitionBytes: TOOL_DEFINITION_BYTES,
      });

      expect(budget.maxContextTokens).toBe(summaryWindow);
    },
  );

  it('gives way to the same env var the API reads', () => {
    expect(summaryConstant('NUM_CTX_ENV_VAR')).toBe(JSON.stringify(NUM_CTX_ENV_VAR));
  });
});
