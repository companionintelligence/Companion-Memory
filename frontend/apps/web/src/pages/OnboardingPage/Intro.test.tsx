import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Intro } from './Intro';

const user = vi.hoisted(() => ({ id: 'u1', name: 'Bennett' }));

vi.mock('@/hooks', () => ({
  useCurrentUser: () => ({ user }),
}));

describe('Intro typing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('plays once and stays on the finished text if the step mounts again', async () => {
    const first = render(<Intro />);

    for (let step = 0; step < 40; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
    }

    expect(screen.getByText('Your companion will learn more as you interact.')).toBeInTheDocument();
    expect(screen.getByText('Welcome, Bennett')).toBeInTheDocument();

    first.unmount();
    render(<Intro />);

    expect(screen.getByText('Your companion will learn more as you interact.')).toBeInTheDocument();
    expect(screen.getByText('Welcome, Bennett')).toBeInTheDocument();
  });

  it.each([
    ['QA Tester', 'Welcome, QA Tester'],
    ['Anna McDonald', 'Welcome, Anna McDonald'],
    ['  bell hooks ', 'Welcome, bell hooks'],
  ])('greets %j with the name as the person wrote it', async (name, greeting) => {
    Object.assign(user, { id: name, name });
    render(<Intro />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(screen.getByText(greeting)).toBeInTheDocument();
  });
});
