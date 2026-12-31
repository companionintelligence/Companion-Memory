import { DeviceLayoutProvider, fetchJson } from '@ci/common';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import UncloudPage from './UncloudPage';

const flags = vi.hoisted(() => ({ imports: true }));
vi.mock('@/common/feature', () => ({ useFeatures: () => ({ isFeatureEnabled: () => flags.imports }) }));
vi.mock('@/hooks/useSessionAuth', () => ({ useSessionAuth: () => ({ ready: true, headers: {} }) }));
vi.mock('@ci/common', async (original) => ({
  ...(await original<typeof import('@ci/common')>()),
  fetchJson: vi.fn(),
  usePageTitle: vi.fn(),
}));
function show(url = '/uncloud') {
  render(
    <MemoryRouter initialEntries={[url]}>
      <DeviceLayoutProvider args={[]}>
        <UncloudPage />
      </DeviceLayoutProvider>
    </MemoryRouter>,
  );
}

describe('Uncloud and organize', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flags.imports = true;
  });
  afterEach(() => {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });
  it.each([
    ['Paper records', 'Scan a document', '/scan'],
    ['Files and exports', 'Choose an importer', '/sources/import'],
    ['An online account', 'Review services', '/sources/connect'],
  ])('explains consent and links %s to a deliberate action', (choice, action, route) => {
    show();
    fireEvent.click(screen.getByText(choice));
    expect(screen.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/settings/privacy');
    expect(screen.getByRole('link', { name: action })).toHaveAttribute('href', route);
    expect(fetchJson).not.toHaveBeenCalled();
  });
  it('respects the archive feature even on a bookmarked step', () => {
    flags.imports = false;
    show('/uncloud?from=export');
    expect(screen.queryByText('Choose an importer')).toBeNull();
    expect(screen.queryByText('Files and exports')).toBeNull();
    expect(screen.getByText('Paper records')).toBeInTheDocument();
  });
  it('checks status only on request and reports absent administrator evidence without guessing', async () => {
    vi.mocked(fetchJson).mockResolvedValueOnce({});
    show('/uncloud?from=paper');
    fireEvent.click(screen.getByText('Check retrieval and backup'));
    expect(fetchJson).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Check backup status' }));
    expect(await screen.findByText(/unavailable for this account/)).toBeVisible();
    expect(fetchJson).toHaveBeenCalledWith(
      '/api/health/operations',
      expect.objectContaining({ headers: {} }),
    );
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });
  it('sends Memory Desktop, which has no Hub administrator or backups, to the export', () => {
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    show('/uncloud?from=paper&step=verify');
    expect(screen.getByText(/Memory Desktop doesn’t make backups/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Your data' })).toHaveAttribute('href', '/settings/data');
    // A new installation gives the person a new account, and the import refuses the file there.
    expect(screen.getByText(/^Keep your original\. .* not into a new installation\.$/)).toBeVisible();
    expect(screen.queryByText(/separate test system/)).toBeNull();
    expect(screen.queryByText(/Hub administrator/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check backup status' })).toBeNull();
  });
});
