// spec/asks/index.md, "Terminal ask states are absorbing and answering can expire"
// spec/tools/index.md, "Approved actions execute at most once"

// Runs under the backend's jest, like every other `*.test.ts` here. Through `node:test` it passed
// inside jest's run while jest failed the file for holding no tests of its own.
import assert from 'node:assert/strict';

import {
  PENDING_ACTION_TRANSITIONS,
  TERMINAL_PENDING_ACTION_STATUSES,
  assertPendingActionTransition,
  authorisesExecution,
  canTransitionPendingAction,
  isTerminalPendingActionStatus,
} from '../tools';

import {
  ASK_TRANSITIONS,
  TERMINAL_ASK_STATUSES,
  assertAskTransition,
  canTransitionAsk,
  isAnswerable,
  isTerminalAskStatus,
} from './askStatus';

test('ask lifecycle keeps terminal states absorbing and allows answering -> expired', () => {
  for (const terminal of TERMINAL_ASK_STATUSES) {
    assert.equal(isTerminalAskStatus(terminal), true);
    assert.deepEqual(ASK_TRANSITIONS[terminal], []);
    assert.equal(canTransitionAsk(terminal, 'delivered'), false);
    assert.throws(() => assertAskTransition(terminal, 'answering'));
  }

  assert.equal(canTransitionAsk('answering', 'expired'), true);
  assert.equal(canTransitionAsk('answering', 'answered'), true);
  assert.equal(isAnswerable('answering', null), true);
  assert.equal(isAnswerable('declined', 'standing'), false);
});

test('pending actions authorise execution only when approved and stay terminal afterward', () => {
  assert.equal(authorisesExecution('approved'), true);
  assert.equal(authorisesExecution('proposed'), false);
  assert.equal(authorisesExecution('executed'), false);
  assert.equal(canTransitionPendingAction('approved', 'executed'), true);
  assert.equal(canTransitionPendingAction('approved', 'declined'), false);
  assert.equal(canTransitionPendingAction('approved', 'expired'), false);
  for (const terminal of TERMINAL_PENDING_ACTION_STATUSES) {
    assert.equal(isTerminalPendingActionStatus(terminal), true);
    assert.deepEqual(PENDING_ACTION_TRANSITIONS[terminal], []);
    assert.throws(() => assertPendingActionTransition(terminal, 'executed'));
  }
});
