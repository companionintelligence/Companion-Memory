import { clearMemorySignInEnded, FetchJsonError, markMemorySignInEnded, setApiKey } from '@ci/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeIndexedDb, type FakeIndexedDb } from '@/test/fakeIndexedDb';

import { uploadFilesToMemory } from './memoryUpload';
import {
  enqueueMemoryUpload,
  flushMemoryUploadQueue,
  rehydrateMemoryUploadQueue,
  saveEarlierUpload,
  UploadWaitingError,
} from './memoryUploadQueue';
import {
  clearWaitingUploads,
  countWaitingUploads,
  countWaitingUploadsFor,
  deleteRefusedUploads,
  getWaitingUpload,
  retryRefusedUploads,
  waitingUploadIds,
} from './waitingUploads';

vi.mock('./memoryUpload', () => ({ uploadFilesToMemory: vi.fn() }));

const upload = vi.mocked(uploadFilesToMemory);

/** What `fetch` rejects with when there is no connection. */
const offline = () => new TypeError('Failed to fetch');

const session = (account: string) => `head.${btoa(JSON.stringify({ sub: account }))}.signature`;
const ME = session('me');

const photo = (name: string) => new File(['bytes'], name, { type: 'image/jpeg' });

function textOf(file: File): Promise<unknown> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsText(file);
  });
}

const sentNames = () => upload.mock.calls.map(([files]) => files.map((file) => file.name).join());

/** Save `name` while Memory cannot be reached. */
async function saveOffline(name: string, authToken: string | null = ME) {
  upload.mockRejectedValueOnce(offline());
  await enqueueMemoryUpload([photo(name)], { authToken, memoryCapture: true }).catch(() => undefined);
  upload.mockClear();
}

let device: FakeIndexedDb;

beforeEach(async () => {
  device = fakeIndexedDb();
  vi.stubGlobal('indexedDB', device.factory);
  localStorage.clear();
  await countWaitingUploadsFor(ME);
  upload.mockReset();
  upload.mockResolvedValue([]);
});

afterEach(async () => {
  await flushMemoryUploadQueue();
  await clearWaitingUploads();
  setApiKey(null);
  clearMemorySignInEnded();
  vi.unstubAllGlobals();
});

describe('a capture that could not be uploaded', () => {
  it('is kept whatever its size, and sent later with what it was saved with', async () => {
    const clip = new File([new Uint8Array(3 * 1024 * 1024)], 'clip.mp4', { type: 'video/mp4' });
    const options = { memoryCapture: true, capturedAt: '2026-12-01T10:00:00.000Z' };
    upload.mockRejectedValueOnce(offline());

    await expect(enqueueMemoryUpload([clip], { ...options, authToken: ME })).rejects.toBeInstanceOf(
      UploadWaitingError,
    );
    expect(await countWaitingUploads()).toBe(1);

    expect(await rehydrateMemoryUploadQueue(ME)).toHaveLength(1);
    expect(upload).toHaveBeenLastCalledWith([clip], { ...options, authToken: ME });
    expect(await countWaitingUploads()).toBe(0);
  });

  it('is on the device before its upload ends, so closing the app does not lose it', async () => {
    let accept = (_files: []) => {};

    upload.mockImplementationOnce(() => new Promise((resolve) => (accept = resolve)));

    const saving = enqueueMemoryUpload([photo('a.jpg')], { authToken: ME });
    await vi.waitFor(async () => expect(await countWaitingUploads()).toBe(1));

    accept([]);
    await saving;
    expect(await countWaitingUploads()).toBe(0);
  });

  it('is not reported as kept when the device has no room for it', async () => {
    device.full = true;
    const failure = offline();
    upload.mockRejectedValueOnce(failure);

    await expect(enqueueMemoryUpload([photo('a.jpg')], { authToken: ME })).rejects.toBe(failure);
  });

  it('keeps both captures when two tabs make their first save in the same millisecond', async () => {
    vi.resetModules();
    const firstTab = await import('./memoryUploadQueue');
    vi.resetModules();
    const secondTab = await import('./memoryUploadQueue');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    upload.mockRejectedValue(offline());

    try {
      await Promise.allSettled([
        firstTab.enqueueMemoryUpload([photo('a.jpg')], { authToken: ME }),
        secondTab.enqueueMemoryUpload([photo('b.jpg')], { authToken: ME }),
      ]);
    } finally {
      clock.mockRestore();
    }

    const rows = await Promise.all((await waitingUploadIds()).map(getWaitingUpload));
    expect(rows.map((row) => row?.files[0].name).sort()).toEqual(['a.jpg', 'b.jpg']);
  });

  it('never replays a write when device storage opens after the save already timed out', async () => {
    vi.useFakeTimers();
    let resume = () => {};

    const open = device.factory.open.bind(device.factory);
    const blocked = vi.spyOn(device.factory, 'open').mockImplementationOnce((name, version) => {
      const request = open(name, version);
      const delayed = { result: request.result } as IDBOpenDBRequest;
      resume = () => delayed.onsuccess?.(new Event('success'));

      return delayed;
    });
    const failure = offline();
    upload.mockRejectedValueOnce(failure);

    try {
      const save = expect(enqueueMemoryUpload([photo('a.jpg')], { authToken: ME })).rejects.toBe(failure);
      await vi.advanceTimersByTimeAsync(6_000);
      await save;
      resume();
    } finally {
      blocked.mockRestore();
      vi.useRealTimers();
    }

    expect(await countWaitingUploads()).toBe(0);
  });

  it('is not kept when nobody is signed in', async () => {
    await saveOffline('a.jpg', null);

    expect(await countWaitingUploads()).toBe(0);
  });

  it('is not sent twice while its own upload has yet to run', async () => {
    let accept = (_files: []) => {};

    upload.mockImplementationOnce(() => new Promise((resolve) => (accept = resolve)));

    const first = enqueueMemoryUpload([photo('first.jpg')], { authToken: ME });
    const resend = rehydrateMemoryUploadQueue(ME);
    const second = enqueueMemoryUpload([photo('second.jpg')], { authToken: ME });
    await vi.waitFor(async () => expect(await countWaitingUploads()).toBe(2));

    accept([]);
    await Promise.all([first, resend, second]);
    expect(sentNames()).toEqual(['first.jpg', 'second.jpg']);
  });
});

describe('with a second tab open', () => {
  /** The locks that this browser's tabs hold, by name. */
  let held: Set<string>;

  beforeEach(() => {
    held = new Set();
    // jsdom has no Web Locks.
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (name: string, ...rest: unknown[]) => {
          const work = rest.at(-1) as (lock: object | null) => unknown;

          if (held.has(name)) {
            // A tab that does not ask with `ifAvailable` waits here for as long as the other holds it.
            return rest.length > 1 ? work(null) : new Promise(() => {});
          }

          held.add(name);

          try {
            return await work({ name });
          } finally {
            held.delete(name);
          }
        },
        query: async () => ({ held: [...held].map((name) => ({ name })) }),
      },
    });
  });

  afterEach(() => Reflect.deleteProperty(navigator, 'locks'));

  it('leaves a capture to the tab that is still sending it, and takes over once that tab is closed', async () => {
    await saveOffline('a.jpg');
    await vi.waitFor(() => expect(held.size).toBe(0));
    const [id] = await waitingUploadIds();
    held.add(id);

    expect(await rehydrateMemoryUploadQueue(ME)).toEqual([]);

    held.delete(id);
    expect(await rehydrateMemoryUploadQueue(ME)).toHaveLength(1);
  });

  it('sends a new capture at once while the other tab is still sending old ones', async () => {
    held.add('ci-waiting-uploads');

    expect(await rehydrateMemoryUploadQueue(ME)).toEqual([]);
    await enqueueMemoryUpload([photo('new.jpg')], { authToken: ME });

    expect(sentNames()).toEqual(['new.jpg']);
  });

  it('tells the other tab which captures it is sending', async () => {
    let accept = (_files: []) => {};

    upload.mockImplementationOnce(() => new Promise((resolve) => (accept = resolve)));

    const saving = enqueueMemoryUpload([photo('a.jpg')], { authToken: ME });
    await vi.waitFor(async () => expect(await countWaitingUploads()).toBe(1));
    expect([...held]).toEqual(await waitingUploadIds());

    accept([]);
    await saving;
    await vi.waitFor(() => expect(held.size).toBe(0));
  });
});

describe('whose captures are sent', () => {
  it('never sends one to another account', async () => {
    await saveOffline('theirs.jpg', session('them'));

    expect(await rehydrateMemoryUploadQueue(ME)).toEqual([]);
    expect(upload).not.toHaveBeenCalled();

    expect(await rehydrateMemoryUploadQueue(session('them'))).toHaveLength(1);
  });

  it('never sends one to the account that signed in while it waited behind another', async () => {
    let accept = (_files: []) => {};

    upload.mockImplementationOnce(() => new Promise((resolve) => (accept = resolve)));
    setApiKey('my-key');

    const first = enqueueMemoryUpload([photo('first.jpg')]);
    const second = enqueueMemoryUpload([photo('second.jpg')]);
    await vi.waitFor(async () => expect(await countWaitingUploads()).toBe(2));

    await clearWaitingUploads();
    setApiKey('their-key');
    accept([]);

    await expect(second).rejects.toThrow('no longer signed in');
    await first;
    expect(sentNames()).toEqual(['first.jpg']);
    expect(await countWaitingUploads()).toBe(0);
  });

  it('sends one saved under a device key that the same account has replaced', async () => {
    const accounts: Record<string, string> = { 'old-key': 'me', 'new-key': 'me', 'their-key': 'them' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const key = (init!.headers as Record<string, string>)['x-api-key'];

        return { ok: true, text: async () => JSON.stringify({ data: { me: { id: accounts[key] } } }) };
      }),
    );
    setApiKey('old-key');
    // While Memory answers, the account of the key is written down.
    await rehydrateMemoryUploadQueue();
    await saveOffline('a.jpg', null);

    setApiKey('their-key');
    expect(await rehydrateMemoryUploadQueue()).toEqual([]);

    setApiKey('new-key');
    expect(await rehydrateMemoryUploadQueue()).toHaveLength(1);
    expect(sentNames()).toEqual(['a.jpg']);
  });

  it('sends nothing while Memory refuses the sign-in of this device', async () => {
    await saveOffline('a.jpg');
    markMemorySignInEnded();

    expect(await rehydrateMemoryUploadQueue(ME)).toEqual([]);
    expect(upload).not.toHaveBeenCalled();
  });
});

describe('a capture that fails again', () => {
  const failure = (status: number, message: string) => new FetchJsonError(status, 'status', message);

  it('does not hold up the ones after it', async () => {
    await saveOffline('a.jpg');
    await saveOffline('b.jpg');
    upload.mockRejectedValueOnce(failure(500, 'Internal server error'));

    expect(await rehydrateMemoryUploadQueue(ME)).toHaveLength(1);
    expect(sentNames()).toEqual(['a.jpg', 'b.jpg']);
    expect(await countWaitingUploads()).toBe(1);
  });

  it('is not held against it when Memory does not accept the sign-in, and the others wait too', async () => {
    await saveOffline('a.jpg');
    await saveOffline('b.jpg');
    upload.mockRejectedValueOnce(failure(401, 'Unauthorized'));

    expect(await rehydrateMemoryUploadQueue(ME)).toEqual([]);
    expect(sentNames()).toEqual(['a.jpg']);
    const [id] = await waitingUploadIds();
    expect((await getWaitingUpload(id))?.tries).toBeUndefined();
  });

  it('stays on the device when Memory turns it down, and goes again only when the person asks', async () => {
    const refusal = failure(413, 'The file is too large.');
    upload.mockRejectedValueOnce(refusal);

    // The person reads what Memory said, as before.
    await expect(enqueueMemoryUpload([photo('a.jpg')], { authToken: ME })).rejects.toBe(refusal);
    upload.mockClear();

    await rehydrateMemoryUploadQueue(ME);
    expect(upload).not.toHaveBeenCalled();
    const [id] = await waitingUploadIds();
    expect((await getWaitingUpload(id))?.refused).toBe('The file is too large.');

    await retryRefusedUploads();
    expect(await rehydrateMemoryUploadQueue(ME)).toHaveLength(1);
    expect(await countWaitingUploads()).toBe(0);
  });

  it.each([502, 503])(
    'is sent again however often a proxy answers %i for a Memory that restarts',
    async (status) => {
      await saveOffline('a.jpg');
      upload.mockRejectedValue(failure(status, 'Not now'));

      for (let i = 0; i < 7; i += 1) {
        await rehydrateMemoryUploadQueue(ME);
      }

      upload.mockResolvedValue([]);
      expect(await rehydrateMemoryUploadQueue(ME)).toHaveLength(1);
      expect(await countWaitingUploads()).toBe(0);
    },
  );

  it('is no longer sent by itself after five errors, and can be deleted', async () => {
    await saveOffline('a.jpg');
    upload.mockRejectedValue(failure(500, 'Internal server error'));

    for (let i = 0; i < 7; i += 1) {
      await rehydrateMemoryUploadQueue(ME);
    }

    expect(upload).toHaveBeenCalledTimes(5);
    expect(await countWaitingUploads()).toBe(1);

    await deleteRefusedUploads();
    expect(await countWaitingUploads()).toBe(0);
  });
});

describe('captures an earlier version left in localStorage', () => {
  const earlier = (id: string, base64: string) => ({
    id,
    createdAt: '2026-10-20T00:00:00.000Z',
    options: { memoryCapture: true },
    files: [{ name: `${id}.txt`, type: 'text/plain', lastModified: 1_700_000_000_000, base64 }],
  });

  it('are not sent by themselves, because nobody knows whose they are', async () => {
    const kept = JSON.stringify([earlier('memo', btoa('bytes'))]);
    localStorage.setItem('ci.memoryUploadQueue.v1', kept);

    expect(await rehydrateMemoryUploadQueue(ME)).toEqual([]);

    expect(upload).not.toHaveBeenCalled();
    expect(localStorage.getItem('ci.memoryUploadQueue.v1')).toBe(kept);
    expect(await countWaitingUploads()).toBe(1);
  });

  it('are sent one by one when the person asks, and one that cannot be read stays', async () => {
    localStorage.setItem(
      'ci.memoryUploadQueue.v1',
      JSON.stringify([earlier('broken', '%%%'), earlier('memo', btoa('recovered-bytes'))]),
    );
    expect(await countWaitingUploads()).toBe(2);

    await expect(saveEarlierUpload('broken', ME)).rejects.toThrow();
    await saveEarlierUpload('memo', ME);

    expect(upload).toHaveBeenCalledTimes(1);
    const [[[file], options]] = upload.mock.calls;
    expect(await textOf(file)).toBe('recovered-bytes');
    expect(file).toMatchObject({ name: 'memo.txt', type: 'text/plain', lastModified: 1_700_000_000_000 });
    expect(options).toEqual({ memoryCapture: true, authToken: ME });
    expect(JSON.parse(localStorage.getItem('ci.memoryUploadQueue.v1') ?? '[]')).toEqual([
      earlier('broken', '%%%'),
    ]);
  });

  it('belong to the person who asked, also when Memory is away at that moment', async () => {
    localStorage.setItem('ci.memoryUploadQueue.v1', JSON.stringify([earlier('memo', btoa('bytes'))]));
    upload.mockRejectedValueOnce(offline());

    await saveEarlierUpload('memo', ME);
    upload.mockClear();

    expect(await rehydrateMemoryUploadQueue(session('someone else'))).toEqual([]);
    expect(await rehydrateMemoryUploadQueue(ME)).toHaveLength(1);
  });

  it('are deleted with the others when the person signs out', async () => {
    localStorage.setItem('ci.memoryUploadQueue.v1', JSON.stringify([earlier('memo', btoa('bytes'))]));
    await saveOffline('a.jpg');
    expect(await countWaitingUploads()).toBe(2);

    await clearWaitingUploads();

    expect(await countWaitingUploads()).toBe(0);
    expect(await rehydrateMemoryUploadQueue(ME)).toEqual([]);
  });
});
