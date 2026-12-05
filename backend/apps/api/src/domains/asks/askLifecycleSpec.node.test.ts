// spec/asks/index.md, "Terminal ask states are absorbing and answering can expire"
// Story: Ask state machine and terminal states / Terminal ask states are absorbing and answering can expire

// Runs under the backend's jest, like every other `*.test.ts` here. Through `node:test` it passed
// inside jest's run while jest failed the file for holding no tests of its own.
import assert from 'node:assert/strict';

import {
  ASK_TRANSITIONS,
  IllegalAskTransitionError,
  TERMINAL_ASK_STATUSES,
  assertAskTransition,
  canTransitionAsk,
  isAnswerable,
  isTerminalAskStatus,
} from './askStatus';
import type { AskStatus } from './types';

const ALL_ASK_STATUSES: readonly AskStatus[] = [
  'sent',
  'delivered',
  'under_review',
  'answering',
  'answered',
  'declined',
  'expired',
];

const EXPECTED_EDGES: Readonly<Record<AskStatus, readonly AskStatus[]>> = {
  sent: ['delivered'],
  delivered: ['under_review', 'answering', 'declined', 'expired'],
  under_review: ['answering', 'declined', 'expired'],
  answering: ['answered', 'expired'],
  answered: [],
  declined: [],
  expired: [],
};

test('ask lifecycle matches the exact documented transition matrix with no self-loops', () => {
  assert.deepEqual(Object.keys(ASK_TRANSITIONS).sort(), [...ALL_ASK_STATUSES].sort());

  for (const from of ALL_ASK_STATUSES) {
    assert.deepEqual(ASK_TRANSITIONS[from], EXPECTED_EDGES[from]);
    assert.equal(canTransitionAsk(from, from), false, `self-loop should be disallowed for ${from}`);

    for (const to of ALL_ASK_STATUSES) {
      const expected = EXPECTED_EDGES[from].includes(to);
      assert.equal(canTransitionAsk(from, to), expected, `unexpected transition result for ${from} -> ${to}`);
      if (expected) {
        assert.equal(assertAskTransition(from, to), to);
      } else {
        assert.throws(
          () => assertAskTransition(from, to),
          (err: unknown) => {
            assert.ok(err instanceof IllegalAskTransitionError);
            assert.equal(err.name, 'IllegalAskTransitionError');
            assert.equal(err.from, from);
            assert.equal(err.to, to);
            assert.match(err.message, new RegExp(`${from}.*${to}`));

            return true;
          },
        );
      }
    }
  }
});

test('terminal ask states (answered, declined, expired) are absorbing', () => {
  assert.deepEqual([...TERMINAL_ASK_STATUSES].sort(), ['answered', 'declined', 'expired']);

  for (const status of ALL_ASK_STATUSES) {
    const terminal = TERMINAL_ASK_STATUSES.includes(status);
    assert.equal(isTerminalAskStatus(status), terminal);
    if (terminal) {
      assert.deepEqual(ASK_TRANSITIONS[status], []);
      for (const next of ALL_ASK_STATUSES) {
        assert.equal(canTransitionAsk(status, next), false);
      }
    }
  }
});

test('delivered, under_review, and answering can expire; sent never persists un-delivered', () => {
  assert.equal(canTransitionAsk('sent', 'delivered'), true);
  assert.equal(canTransitionAsk('sent', 'expired'), false);
  assert.equal(canTransitionAsk('delivered', 'expired'), true);
  assert.equal(canTransitionAsk('under_review', 'expired'), true);
  assert.equal(canTransitionAsk('answering', 'expired'), true);
  assert.equal(canTransitionAsk('answering', 'answered'), true);
});

test('isAnswerable allows answering or delivered with standing consent basis, and rejects all others', () => {
  for (const status of ALL_ASK_STATUSES) {
    for (const basis of [null, undefined, 'grant-standing'] as const) {
      const expected = status === 'answering' || (status === 'delivered' && basis != null);
      assert.equal(isAnswerable(status, basis), expected, `isAnswerable(${status}, ${String(basis)})`);
    }
  }
});

test('answered is reachable from sent only through answering', () => {
  assert.equal(canTransitionAsk('sent', 'answered'), false);
  assert.equal(canTransitionAsk('delivered', 'answered'), false);
  assert.equal(canTransitionAsk('under_review', 'answered'), false);

  let state: AskStatus = 'sent';
  state = assertAskTransition(state, 'delivered');
  state = assertAskTransition(state, 'under_review');
  state = assertAskTransition(state, 'answering');
  state = assertAskTransition(state, 'answered');
  assert.equal(state, 'answered');
  assert.equal(isTerminalAskStatus(state), true);
});
