import { FetchJsonError, setApiKey } from '@ci/common';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { uploadFilesToMemory } from '@/lib/memoryUpload';
import {
  enqueueMemoryUpload,
  flushMemoryUploadQueue,
  rehydrateMemoryUploadQueue,
} from '@/lib/memoryUploadQueue';
import {
  clearWaitingUploads,
  countWaitingUploads,
  countWaitingUploadsFor,
  deleteRefusedUploads,
  getWaitingUpload,
  retryRefusedUploads,
  waitingUploadIds,
} from '@/lib/waitingUploads';
import { fakeIndexedDb } from '@/test/fakeIndexedDb';

import { WaitingCaptures } from './WaitingCaptures';

const h = vi.hoisted(() => ({ session: `head.${btoa(JSON.stringify({ sub: 'me' }))}.signature` }));

vi.mock('@/hooks', () => ({ useAuth: () => [{ authToken: h.session }] }));
vi.mock('@/lib/memoryUpload', () => ({ uploadFilesToMemory: vi.fn() }));

const upload = vi.mocked(uploadFilesToMemory);

async function saveFailing(error: Error) {
  upload.mockRejectedValueOnce(error);
  await enqueueMemoryUpload([new File(['a'], 'a.jpg')], { authToken: h.session }).catch(() => undefined);
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(async () => {
  vi.stubGlobal('indexedDB', fakeIndexedDb().factory);
  await countWaitingUploadsFor(h.session);
  upload.mockReset();
  upload.mockResolvedValue([]);
});

afterEach(async () => {
  await flushMemoryUploadQueue();
  setApiKey(null);
  await clearWaitingUploads();
  await countWaitingUploadsFor(null);
  vi.unstubAllGlobals();
});

it('says nothing when Memory has everything', () => {
  render(<WaitingCaptures />);

  expect(screen.getByRole('status')).toBeEmptyDOMElement();
});

it('says how many captures wait, and asks nothing of the person', async () => {
  await saveFailing(new TypeError('Failed to fetch'));
  await saveFailing(new TypeError('Failed to fetch'));

  render(<WaitingCaptures />);

  expect(
    await screen.findByText('Waiting to be sent to Memory: 2. Kept on this device until then.'),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});

it('keeps the captures of another account apart, and lets nobody else delete what was turned down', async () => {
  await saveFailing(new TypeError('Failed to fetch'));
  await saveFailing(new FetchJsonError(413, 'Payload Too Large', 'The file is too large.'));

  await countWaitingUploadsFor(`head.${btoa(JSON.stringify({ sub: 'someone else' }))}.signature`);
  render(<WaitingCaptures />);

  expect(
    await screen.findByText(
      'On this device for another account: 2. Sent when that account signs in here. Signing out deletes them.',
    ),
  ).toBeInTheDocument();
  expect(screen.queryByText(/Waiting to be sent/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button')).not.toBeInTheDocument();

  await deleteRefusedUploads();
  expect(await countWaitingUploads()).toBe(2);
});

it.each([null, 'unverified-device-key'])(
  'hides refusals and blocks retry and deletion without a matching owner (key %s)',
  async (key) => {
    const reason = 'The private attachment is too large.';
    await saveFailing(new FetchJsonError(413, 'Payload Too Large', reason));
    const [id] = await waitingUploadIds();

    setApiKey(key);
    await countWaitingUploadsFor(null);
    render(<WaitingCaptures />);

    expect(screen.getByRole('status')).not.toHaveTextContent(reason);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    await deleteRefusedUploads();
    await retryRefusedUploads();
    expect((await getWaitingUpload(id))?.refused).toBe(reason);
  },
);

it('does not apply a pending deletion to an account that just signed in', async () => {
  await saveFailing(new FetchJsonError(413, 'Payload Too Large', 'Too large.'));
  await countWaitingUploadsFor(`head.${btoa(JSON.stringify({ sub: 'someone else' }))}.signature`);
  const deletion = deleteRefusedUploads();
  await countWaitingUploadsFor(h.session);
  await deletion;

  expect(await countWaitingUploads()).toBe(1);
});

it('shows a refusal again after Memory identifies a new key for the same account', async () => {
  const reason = 'The attachment is too large.';
  await saveFailing(new FetchJsonError(413, 'Payload Too Large', reason));
  setApiKey('replacement-key');
  await countWaitingUploadsFor(null);
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    text: async () => JSON.stringify({ data: { me: { id: 'me' } } }),
  }));
  upload.mockClear();

  await rehydrateMemoryUploadQueue();
  render(<WaitingCaptures />);

  expect(screen.getByRole('status')).toHaveTextContent(reason);
  expect(upload).not.toHaveBeenCalled();
});

it('gives the reason Memory turned a capture down, and sends it again when asked', async () => {
  await saveFailing(new FetchJsonError(413, 'Payload Too Large', 'The file is too large.'));
  render(<WaitingCaptures />);

  expect(
    await screen.findByText(
      'Not accepted by Memory: 1. Still on this device. Reason: The file is too large.',
    ),
  ).toBeInTheDocument();

  upload.mockClear();
  click('Try again');

  await waitFor(() => expect(screen.getByRole('status')).toBeEmptyDOMElement());
  expect(upload).toHaveBeenCalledTimes(1);
});

it('asks before it deletes what may be the only copy', async () => {
  await saveFailing(new FetchJsonError(413, 'Payload Too Large'));
  render(<WaitingCaptures />);
  await screen.findByRole('button', { name: 'Delete' });

  click('Delete');
  expect(screen.getByText(/There may be no other copy\./)).toBeInTheDocument();
  click('Keep');
  expect(await countWaitingUploads()).toBe(1);

  click('Delete');
  click('Delete for good');
  await waitFor(() => expect(screen.getByRole('status')).toBeEmptyDOMElement());
  expect(await countWaitingUploads()).toBe(0);
});

/** Leave captures where an earlier version kept them, one for each content. */
function leaveEarlier(...contents: string[]) {
  localStorage.setItem(
    'ci.memoryUploadQueue.v1',
    JSON.stringify(
      contents.map((base64, n) => ({
        id: `earlier-${n}`,
        createdAt: '2026-10-20T00:00:00.000Z',
        options: { memoryCapture: true },
        files: [{ name: `${n}.jpg`, type: 'image/jpeg', lastModified: 0, base64 }],
      })),
    ),
  );
}

it('sends a capture of unknown origin only when the person says it is for their Memory', async () => {
  leaveEarlier(btoa('photo'));
  render(<WaitingCaptures />);

  expect(await screen.findByText(/Kept by an earlier version of this app: 1\./)).toBeInTheDocument();
  expect(screen.queryByText(/Waiting to be sent/)).not.toBeInTheDocument();
  expect(upload).not.toHaveBeenCalled();

  click('Save to my Memory');

  await waitFor(() => expect(screen.getByRole('status')).toBeEmptyDOMElement());
  expect(upload).toHaveBeenCalledTimes(1);
});

it('says when a capture of unknown origin cannot be saved, and deletes it only after asking', async () => {
  leaveEarlier('%%%');
  render(<WaitingCaptures />);

  fireEvent.click(await screen.findByRole('button', { name: 'Save to my Memory' }));
  expect(await screen.findByText(/could not be saved\. It is still on this device\./)).toBeInTheDocument();

  click('Delete');
  expect(screen.getByText(/There may be no other copy\./)).toBeInTheDocument();
  click('Keep');
  expect(await countWaitingUploads()).toBe(1);

  click('Delete');
  click('Delete for good');
  await waitFor(() => expect(screen.getByRole('status')).toBeEmptyDOMElement());
  expect(await countWaitingUploads()).toBe(0);
  expect(upload).not.toHaveBeenCalled();
});
