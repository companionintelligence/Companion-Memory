// spec/tools/index.md, "Approved actions execute at most once"
// Story: Tool execution requires owner approval and runs at most once / Approved actions execute at most once

// Runs under the backend's jest, like every other `*.test.ts` here. Through `node:test` it passed
// inside jest's run while jest failed the file for holding no tests of its own.
import assert from 'node:assert/strict';

import {
  IllegalPendingActionTransitionError,
  PENDING_ACTION_STATUSES,
  PENDING_ACTION_TRANSITIONS,
  TERMINAL_PENDING_ACTION_STATUSES,
  assertPendingActionTransition,
  authorisesExecution,
  canTransitionPendingAction,
  isTerminalPendingActionStatus,
  type PendingActionStatus,
} from './pendingActionStatus';

const EXPECTED_EDGES: Readonly<Record<PendingActionStatus, readonly PendingActionStatus[]>> = {
  proposed: ['approved', 'declined', 'expired'],
  approved: ['executed'],
  executed: [],
  declined: [],
  expired: [],
};

test('pending action lifecycle matches the exact documented transition matrix with no self-loops', () => {
  assert.deepEqual(Object.keys(PENDING_ACTION_TRANSITIONS).sort(), [...PENDING_ACTION_STATUSES].sort());

  for (const from of PENDING_ACTION_STATUSES) {
    assert.deepEqual(PENDING_ACTION_TRANSITIONS[from], EXPECTED_EDGES[from]);
    assert.equal(canTransitionPendingAction(from, from), false, `self-loop should be disallowed for ${from}`);

    for (const to of PENDING_ACTION_STATUSES) {
      const expected = EXPECTED_EDGES[from].includes(to);
      assert.equal(
        canTransitionPendingAction(from, to),
        expected,
        `unexpected transition result for ${from} -> ${to}`,
      );
      if (expected) {
        assert.equal(assertPendingActionTransition(from, to), to);
      } else {
        assert.throws(
          () => assertPendingActionTransition(from, to),
          (err: unknown) => {
            assert.ok(err instanceof IllegalPendingActionTransitionError);
            assert.equal(err.name, 'IllegalPendingActionTransitionError');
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

test('approved actions cannot be declined, expired, or un-approved, and execute at most once', () => {
  assert.equal(canTransitionPendingAction('proposed', 'executed'), false);
  assert.equal(canTransitionPendingAction('approved', 'declined'), false);
  assert.equal(canTransitionPendingAction('approved', 'expired'), false);
  assert.equal(canTransitionPendingAction('approved', 'proposed'), false);
  assert.equal(canTransitionPendingAction('approved', 'executed'), true);

  let state: PendingActionStatus = 'proposed';
  assert.equal(authorisesExecution(state), false);
  state = assertPendingActionTransition(state, 'approved');
  assert.equal(authorisesExecution(state), true);
  state = assertPendingActionTransition(state, 'executed');
  assert.equal(authorisesExecution(state), false);
  assert.equal(isTerminalPendingActionStatus(state), true);
});

test('only approved authorises execution and terminal states stay absorbing', () => {
  assert.deepEqual([...TERMINAL_PENDING_ACTION_STATUSES].sort(), ['declined', 'executed', 'expired']);

  const authorising = PENDING_ACTION_STATUSES.filter(authorisesExecution);
  assert.deepEqual(authorising, ['approved']);

  for (const status of PENDING_ACTION_STATUSES) {
    const terminal = TERMINAL_PENDING_ACTION_STATUSES.includes(status);
    assert.equal(isTerminalPendingActionStatus(status), terminal);
    if (terminal) {
      assert.deepEqual(PENDING_ACTION_TRANSITIONS[status], []);
      for (const next of PENDING_ACTION_STATUSES) {
        assert.equal(canTransitionPendingAction(status, next), false);
      }
    }
  }
});
