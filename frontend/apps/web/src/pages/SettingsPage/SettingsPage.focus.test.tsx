import type { ReactNode } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { SettingsPage } from './SettingsPage';

vi.mock('@ci/common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ci/common')>();
  // Rendered in place: the slot it fills lives in the app layout, which this test does not mount.
  const Slot = ({ children }: { children?: ReactNode }) => <>{children}</>;

  return {
    ...actual,
    Portal: Object.assign(Slot, { Slot }),
    useDeviceLayout: () => ({ isMobile: false }),
    usePageTitle: () => undefined,
  };
});

vi.mock('@/common/feature', () => ({ useFeatures: () => ({ isFeatureEnabled: () => false }) }));
vi.mock('./SettingsSections', () => ({
  SettingsSectionBody: () => (
    <>
      <input aria-label="Display name" />
      <button type="button">Save name</button>
    </>
  ),
}));

/** Settings over a page with a search box and a rail button behind it, as the app shows it. */
function renderSettings() {
  render(
    <MemoryRouter initialEntries={['/settings/appearance']}>
      <input aria-label="Search memory" />
      <button type="button">People</button>
      <Routes>
        <Route path="/settings/*" element={<SettingsPage />} />
      </Routes>
    </MemoryRouter>,
  );

  return screen.getByRole('dialog', { name: 'Settings' });
}

const tab = (shiftKey = false) =>
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Tab', shiftKey });

describe('SettingsPage as a modal window', () => {
  it('is announced as a modal dialog named Settings', () => {
    const dialog = renderSettings();

    expect(dialog).toHaveAttribute('aria-modal', 'true');
  });

  it('takes focus when it opens', () => {
    const dialog = renderSettings();

    expect(dialog).toHaveFocus();
  });

  it('wraps Tab from its last control to its first instead of moving on to the page behind', () => {
    const dialog = renderSettings();
    const last = screen.getByRole('button', { name: 'Save name' });

    last.focus();
    tab();

    expect(document.activeElement).not.toBe(screen.getByLabelText('Search memory'));
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close settings' }));
  });

  it('wraps Shift+Tab from its first control to its last', () => {
    renderSettings();

    screen.getByRole('button', { name: 'Close settings' }).focus();
    tab(true);

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save name' }));
  });

  it('brings focus back inside when it has ended up on the page behind', () => {
    const dialog = renderSettings();

    screen.getByLabelText('Search memory').focus();
    tab();

    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });

  it('leaves Tab inside the window alone between its own controls', () => {
    renderSettings();
    const field = screen.getByLabelText('Display name');

    field.focus();
    const event = fireEvent.keyDown(field, { key: 'Tab' });

    // Not handled: the browser moves focus on to the next control itself.
    expect(event).toBe(true);
    expect(field).toHaveFocus();
  });
});
