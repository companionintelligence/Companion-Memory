import type { ReactNode } from 'react';

import { Portal } from '@ci/common';
import { fireEvent, render, screen } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { SettingsPage } from './SettingsPage';

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  useDeviceLayout: () => ({ isMobile: false }),
  usePageTitle: () => undefined,
}));

vi.mock('@/common/feature', () => ({ useFeatures: () => ({ isFeatureEnabled: () => false }) }));
vi.mock('./SettingsSections', async () => {
  const { Link } = await import('react-router-dom');

  return {
    SettingsSectionBody: () => (
      <>
        <Link to="/jobs">View jobs</Link>
        <input aria-label="Display name" />
        <button type="button">Save name</button>
      </>
    ),
  };
});

/**
 * Settings over a page with a search box and a rail button behind it, as the app shows it. The overlay slot comes
 * after the routes, as in the app layout, so it is not in the page yet when Settings first renders. `layer` stands for
 * a select list or dialog opened from inside Settings, which Radix renders at the end of the body.
 */
function renderSettings(layer?: ReactNode) {
  render(
    <MemoryRouter initialEntries={['/settings/appearance']}>
      <input aria-label="Search memory" />
      <button type="button">People</button>
      <Routes>
        <Route path="/settings/*" element={<SettingsPage />} />
      </Routes>
      <Portal id="overlay-modal" />
      {layer ? createPortal(layer, document.body) : null}
    </MemoryRouter>,
  );

  return screen.getByRole('dialog', { name: 'Settings' });
}

function OpenSettings() {
  const navigate = useNavigate();

  return (
    <button type="button" onClick={() => navigate('/settings/appearance')}>
      Open settings
    </button>
  );
}

/** A page with a button that opens Settings over it. Returns that button once Settings is open. */
function openFromPage() {
  render(
    <MemoryRouter initialEntries={['/memory']}>
      <OpenSettings />
      <Routes>
        <Route path="/settings/*" element={<SettingsPage />} />
        <Route path="*" element={null} />
      </Routes>
      <Portal id="overlay-modal" />
    </MemoryRouter>,
  );
  const opener = screen.getByRole('button', { name: 'Open settings' });

  opener.focus();
  fireEvent.click(opener);

  return opener;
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

  it('leaves Tab to a list, menu or dialog opened from inside it', () => {
    renderSettings(
      <div role="listbox" data-state="open">
        <button type="button">Europe/Berlin</button>
      </div>,
    );
    const option = screen.getByRole('button', { name: 'Europe/Berlin' });

    option.focus();
    const event = fireEvent.keyDown(option, { key: 'Tab' });

    expect(event).toBe(true);
    expect(option).toHaveFocus();
  });

  it('keeps Tab going round it while a help popover opened by hovering is showing', () => {
    renderSettings(
      <div role="dialog" data-state="open">
        About autonomy
      </div>,
    );

    screen.getByRole('button', { name: 'Save name' }).focus();
    tab();

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close settings' }));
  });

  it('leaves Tab to the toaster, which stays usable while it is open', () => {
    renderSettings(
      <ol data-sonner-toaster tabIndex={-1}>
        <li>
          <button type="button">Undo</button>
        </li>
      </ol>,
    );
    const action = screen.getByRole('button', { name: 'Undo' });

    action.focus();
    const event = fireEvent.keyDown(action, { key: 'Tab' });

    expect(event).toBe(true);
    expect(action).toHaveFocus();
  });

  it('leaves focus to the page a link inside it goes to', () => {
    const opener = openFromPage();

    fireEvent.click(screen.getByRole('link', { name: 'View jobs' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).not.toHaveFocus();
  });

  it('gives focus back to what opened it when it closes', () => {
    const opener = openFromPage();

    expect(screen.getByRole('dialog', { name: 'Settings' })).toHaveFocus();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('makes the page behind inert while it is open and not after it closes', () => {
    const opener = openFromPage();
    const dialog = screen.getByRole('dialog', { name: 'Settings' });

    expect(opener).toHaveAttribute('inert');
    expect(dialog.closest('[inert]')).toBeNull();

    fireEvent.keyDown(dialog, { key: 'Escape' });

    expect(document.querySelector('[inert]')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('leaves alone what was already inert behind it', () => {
    render(
      <MemoryRouter initialEntries={['/memory']}>
        <OpenSettings />
        <nav inert aria-label="Drawer" />
        <Routes>
          <Route path="/settings/*" element={<SettingsPage />} />
          <Route path="*" element={null} />
        </Routes>
        <Portal id="overlay-modal" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Settings' }), { key: 'Escape' });

    expect(screen.getByRole('navigation', { name: 'Drawer', hidden: true })).toHaveAttribute('inert');
  });
});
