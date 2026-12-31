import { AlertDialog } from '@ci/shadcn';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

/**
 * AlertDialog.Action used to render the default button variant whatever it was
 * given. Its `ci-primary-surface` rule is unlayered CSS, so it beat the
 * `bg-destructive` utility the destructive confirms added. Log out, Leave and
 * the rest came out teal. The action now takes the button's `variant`.
 */
function renderAction(variant?: 'destructive') {
  render(
    <AlertDialog open>
      <AlertDialog.Content>
        <AlertDialog.Title>Delete it?</AlertDialog.Title>
        <AlertDialog.Description>It goes for good.</AlertDialog.Description>
        <AlertDialog.Footer>
          <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
          <AlertDialog.Action variant={variant}>Delete</AlertDialog.Action>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog>,
  );

  return screen.getByRole('button', { name: 'Delete' });
}

describe('AlertDialog.Action', () => {
  it('is the primary button by default', () => {
    const action = renderAction();

    expect(action).toHaveClass('ci-primary-surface');
    expect(action).not.toHaveClass('bg-destructive');
  });

  it('takes the destructive variant, without the primary surface', () => {
    const action = renderAction('destructive');

    expect(action).toHaveClass('bg-destructive', 'text-destructive-foreground');
    expect(action).not.toHaveClass('ci-primary-surface');
  });
});
