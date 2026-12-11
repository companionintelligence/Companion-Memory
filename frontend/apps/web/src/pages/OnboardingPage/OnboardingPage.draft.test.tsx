import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DRAFT_SAVE_DELAY_MS, OnboardingPage } from './OnboardingPage';

/**
 * A reload during setup says "Welcome back. Everything you've entered is
 * saved." It used to bring back only the steps already left: the page saved
 * when the step changed and at no other time, so what was typed on the step
 * on screen was lost. These go through the real page, because the defect was
 * in when the page saves, not in any one step.
 */

const h = vi.hoisted(() => ({
  saveProgress: vi.fn(async (..._args: unknown[]) => {}),
  fetchProgress: vi.fn(async () => ({
    stepKey: 'people' as const,
    draft: {},
    updatedAt: '2026-12-09T10:00:00.000Z',
  })),
}));

vi.mock('./useOnboardingProgress', () => ({
  useOnboardingProgress: () => ({
    loading: false,
    error: null,
    fetchProgress: h.fetchProgress,
    saveProgress: h.saveProgress,
  }),
}));

vi.mock('@/hooks', () => ({
  useCurrentUser: () => ({
    user: { id: 'u1', email: 'jsmith@example.com', name: 'J Smith', onboarded: false },
    loading: false,
    error: undefined,
  }),
  useAuth: () => [{ authToken: 'test-token' }, { logout: vi.fn() }],
}));

vi.mock('@/common/feature', () => ({
  useFeatures: () => ({ isFeatureEnabled: () => false }),
}));

vi.mock('@/components/ThemePicker', () => ({
  ThemeToggle: () => <button type="button">Toggle theme</button>,
}));

vi.mock('@/components/AppToaster', () => ({ AppToaster: () => null }));

type SaveCall = [string, { people?: { first: string; last: string }[] }, { keepalive?: boolean }?];

function saves(): SaveCall[] {
  return h.saveProgress.mock.calls as unknown as SaveCall[];
}

async function renderOnPeopleStep() {
  render(<OnboardingPage />);

  await screen.findByText("Welcome back. Everything you've entered is saved.");

  return screen.getAllByPlaceholderText('First')[0];
}

describe('OnboardingPage saves what is typed on the current step', () => {
  beforeEach(() => {
    h.saveProgress.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('saves the step once typing pauses, without leaving it', async () => {
    const first = await renderOnPeopleStep();

    fireEvent.change(first, { target: { value: 'Morgan' } });
    fireEvent.change(screen.getAllByPlaceholderText('Last')[0], { target: { value: 'Varga' } });

    // Loading the draft is not a save, and nothing goes out mid-typing.
    expect(h.saveProgress).not.toHaveBeenCalled();

    await waitFor(() => expect(h.saveProgress).toHaveBeenCalledTimes(1), {
      timeout: DRAFT_SAVE_DELAY_MS + 2_000,
    });

    const [stepKey, draft] = saves()[0];

    expect(stepKey).toBe('people');
    expect(draft.people?.[0]).toMatchObject({ first: 'Morgan', last: 'Varga' });
  });

  it('saves what was typed when the page goes away before the pause', async () => {
    const first = await renderOnPeopleStep();

    fireEvent.change(first, { target: { value: 'Morgan' } });

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });

    expect(h.saveProgress).toHaveBeenCalledTimes(1);

    const [stepKey, draft, options] = saves()[0];

    expect(stepKey).toBe('people');
    expect(draft.people?.[0]).toMatchObject({ first: 'Morgan' });
    // A save started as the page unloads only arrives if it may outlive the page.
    expect(options).toEqual({ keepalive: true });

    // Nothing was left waiting to go out twice.
    await new Promise((resolve) => setTimeout(resolve, DRAFT_SAVE_DELAY_MS + 200));
    expect(h.saveProgress).toHaveBeenCalledTimes(1);
  });

  it('does not write anything when the page goes away with nothing typed', async () => {
    await renderOnPeopleStep();

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });

    expect(h.saveProgress).not.toHaveBeenCalled();
  });

  it('lets a step change carry the typing instead of saving it twice', async () => {
    const first = await renderOnPeopleStep();

    fireEvent.change(first, { target: { value: 'Morgan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    await waitFor(() => expect(h.saveProgress).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, DRAFT_SAVE_DELAY_MS + 200));

    expect(h.saveProgress).toHaveBeenCalledTimes(1);

    const [stepKey, draft] = saves()[0];

    expect(stepKey).toBe('focus-areas');
    expect(draft.people?.[0]).toMatchObject({ first: 'Morgan' });
  });
});
