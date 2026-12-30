import {
  DeviceLayoutProvider,
  canScanNativeDocument,
  fetchJson,
  getApiBaseUrl,
  scanNativeDocument,
} from '@ci/common';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { pickFromUserDevice } from '@/lib/pickPhotosFromLibrary';

import { backupMessage } from './BackupGuide';
import { preparePage } from './scan';
import { ScanFlow } from './ScanPage';

vi.mock('@ci/common', async (original) => ({
  ...(await original<typeof import('@ci/common')>()),
  canScanNativeDocument: vi.fn(),
  scanNativeDocument: vi.fn(),
  getApiBaseUrl: vi.fn(),
  fetchJson: vi.fn(),
}));
vi.mock('@/lib/pickPhotosFromLibrary', () => ({ pickFromUserDevice: vi.fn() }));
vi.mock('./scan', async (original) => ({
  ...(await original<typeof import('./scan')>()),
  preparePage: vi.fn(),
}));
vi.mock('@/pages/MemoryPage/Components/EntityDetails/DocumentSearchStatus', () => ({
  DocumentSearchStatus: ({ id }: { id: string }) => <p>{atob(id)}</p>,
}));

const id = '40c7c8fc-ce65-4fe9-bfe1-14c110111111';
const scan = {
  file: new File(['%PDF-1.4\nscanner'], 'camera.pdf', { type: 'application/pdf' }),
  pageCount: 2,
  recognizedPages: 1,
};
const verifyOwner = vi.fn(async () => true);

function mount(online = true, host = 'https://home.example.test') {
  return render(
    <MemoryRouter>
      <DeviceLayoutProvider args={[]}>
        <ScanFlow verifyOwner={verifyOwner} host={host} name="Sam" online={online} headers={{}} origin="" />
      </DeviceLayoutProvider>
    </MemoryRouter>,
  );
}

async function review() {
  fireEvent.click(await screen.findByRole('button', { name: 'Scan pages' }));
  await screen.findByRole('heading', { name: 'Review your PDF' });
  fireEvent.change(screen.getByLabelText('Document title'), { target: { value: 'Bicycle parts' } });
  fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'Receipt' } });
  fireEvent.change(screen.getByLabelText('Document date (optional)'), { target: { value: '2026-11-03' } });

  return screen.getByRole('button', { name: 'Save to Memory' });
}

function consent() {
  fireEvent.click(screen.getByRole('checkbox'));
}

describe('private scan', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getApiBaseUrl).mockReturnValue('');
    vi.mocked(canScanNativeDocument).mockResolvedValue(true);
    vi.mocked(scanNativeDocument).mockResolvedValue(scan);
    vi.mocked(fetchJson).mockResolvedValue([{ id }]);
    // Vitest 5.1's own version can't read a jsdom 31.3 Blob, and throws.
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:paper');
  });
  it('keeps pages local until review and a deliberate save, and checks search separately', async () => {
    mount();
    expect(scanNativeDocument).not.toHaveBeenCalled();
    const save = await review();
    expect(screen.getByText(/Some pages have no readable text/)).toBeVisible();
    expect(save).toBeDisabled();
    expect(fetchJson).not.toHaveBeenCalled();
    consent();
    fireEvent.click(save);
    fireEvent.click(save);
    expect(await screen.findByText('file:' + id)).toBeVisible();
    expect(verifyOwner).toHaveBeenCalledOnce();
    expect(fetchJson).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetchJson).mock.calls[0]!;
    expect(url).toBe('/api/files/upload');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    const data = init?.body as FormData;
    expect((data.get('files') as File).name).toBe('2026-11-03 - Receipt - Bicycle parts.pdf');
    expect(data.get('skipDescription')).toBe('true');
    expect(data.get('memoryCapture')).toBe('true');
    expect(data.has('capturedAt')).toBe(false);
    expect(screen.getByRole('button', { name: 'Check backup status' })).toBeVisible();
    expect(localStorage.getItem('ci.memoryUploadQueue.v1')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Scan another document' }));
    expect(await review()).toBeDisabled();
  });
  it('offers a browser copy without consent or transfer and releases it on discard', async () => {
    const create = vi.fn().mockReturnValue('blob:paper');
    const revoke = vi.fn();
    class DraftURL extends URL {
      static override createObjectURL = create;

      static override revokeObjectURL = revoke;
    }
    vi.stubGlobal('URL', DraftURL);
    try {
      mount(false);
      const save = await review();
      fireEvent.click(screen.getByText('Keep a copy on this device'));
      const copy = screen.getByRole('link', { name: 'Download PDF' });
      expect(copy).toHaveAttribute('download', '2026-11-03 - Receipt - Bicycle parts.pdf');
      expect(copy).toHaveAttribute('href', 'blob:paper');
      expect(create).toHaveBeenCalledWith(scan.file);
      expect(save).toBeDisabled();
      expect(fetchJson).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Discard and rescan' }));
      expect(revoke).toHaveBeenCalledWith('blob:paper');
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('does not fall back to a second picker on cancellation', async () => {
    vi.mocked(scanNativeDocument).mockResolvedValue(null);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Scan pages' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Scan pages' })).toBeEnabled());
    expect(pickFromUserDevice).not.toHaveBeenCalled();
    expect(fetchJson).not.toHaveBeenCalled();
  });
  it('allows recovery after a stalled save and ignores a late success', async () => {
    let finish!: (data: { id: string }[]) => void;
    vi.mocked(fetchJson).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mount();
    const save = await review();
    consent();
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(save);
      });
      expect(fetchJson).toHaveBeenCalledOnce();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(vi.mocked(fetchJson).mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(screen.getByText(/Could not confirm the save/)).toBeVisible();
      await act(async () => finish([{ id }]));
      expect(screen.queryByText('Saved to Memory')).toBeNull();
      expect(save).toBeEnabled();
      expect(fetchJson).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  it('never uploads to a changed account', async () => {
    verifyOwner.mockResolvedValueOnce(false);
    mount();
    const save = await review();
    consent();
    fireEvent.click(save);
    await screen.findByText(/Could not confirm|account again/);
    expect(fetchJson).not.toHaveBeenCalled();
  });
  it('rechecks the Hub after refreshing the profile', async () => {
    verifyOwner.mockImplementationOnce(async () => {
      vi.mocked(getApiBaseUrl).mockReturnValue('https://different.test');

      return true;
    });
    mount();
    const save = await review();
    consent();
    fireEvent.click(save);
    await screen.findByText(/Could not confirm|account again/);
    expect(fetchJson).not.toHaveBeenCalled();
  });
  it.each([
    [false, 'https://home.example.test'],
    [true, 'http://home.example.test'],
  ] as const)('refuses a disconnected or unencrypted save (%s, %s)', async (online, host) => {
    mount(online, host);
    const save = await review();
    consent();
    expect(save).toBeDisabled();
    expect(fetchJson).not.toHaveBeenCalled();
  });
  it('keeps an unconfirmed PDF for retry instead of announcing success', async () => {
    vi.mocked(fetchJson).mockResolvedValueOnce([]);
    mount();
    const save = await review();
    consent();
    fireEvent.click(save);
    await screen.findByText(/Could not confirm the save/);
    expect(screen.getByLabelText('Document title')).toHaveValue('Bicycle parts');
    expect(screen.queryByText('Saved to Memory')).toBeNull();
    fireEvent.click(save);
    expect(await screen.findByText('Saved to Memory')).toBeVisible();
  });
  it('does not let a canceled page arrive after the user returns to the empty scanner', async () => {
    vi.mocked(pickFromUserDevice).mockResolvedValue([new File(['img'], 'draft.jpg', { type: 'image/jpeg' })]);
    let finish!: (b: Blob) => void;
    vi.mocked(preparePage).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Choose photos' }));
    await screen.findByText('Preparing page 1…');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    finish(new Blob(['image']));
    await waitFor(() => expect(screen.queryByText('Preparing page 1…')).not.toBeInTheDocument());
    expect(screen.queryByAltText('Selected page')).not.toBeInTheDocument();
  });
  it('distinguishes missing backup evidence from a full restore drill', () => {
    expect(backupMessage(null)).toMatch(/unavailable/);
    expect(backupMessage({ state: 'not_configured' })).toMatch(/schedule/);
    expect(backupMessage({ state: 'overdue' })).toMatch(/attention/);
    expect(backupMessage({ state: 'complete', lastSuccessAt: '2026-12-03T00:00:00Z' })).toMatch(
      /does not confirm/,
    );
  });
});
