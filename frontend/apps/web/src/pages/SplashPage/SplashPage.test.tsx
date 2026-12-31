import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { SplashPage } from './SplashPage';

vi.mock('@/components/ThemePicker', () => ({ ThemeToggle: () => null }));
vi.mock('@/components/AnimatedBackground', () => ({ AnimatedBackground: () => null }));
vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  useReducedMotion: () => true,
}));

describe('SplashPage', () => {
  it('centres its column inside the scroller, so a low window can still scroll to the logo', () => {
    render(
      <MemoryRouter>
        <SplashPage />
      </MemoryRouter>,
    );

    const scroller = screen.getByRole('link', { name: 'Get started' }).closest('.overflow-y-auto');

    expect(scroller).not.toHaveClass('justify-center');
    expect(scroller?.firstElementChild).toHaveClass('min-h-full', 'justify-center');
  });
});
