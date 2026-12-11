import { Camera } from '@ci/capture';
import { DeviceLayoutProvider } from '@ci/common';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The round buttons along the bottom of the desktop Capture dialog, and the
 * file a recorded video becomes.
 *
 * The buttons used to carry their names only in hover tooltips, so a screen
 * reader found seven unnamed buttons. One of them, Settings, had no handler at
 * all. And a clip recorded with sound kept the recorder's full type, which
 * Chromium reports as `video/mp4;codecs=avc1,opus`: the api's upload parser
 * can't read that unquoted comma and stored the video as `text/plain`.
 */

class FakeMediaStreamTrack {
  enabled = true;

  readyState: 'live' | 'ended' = 'live';

  constructor(public readonly kind: 'audio' | 'video') {}

  stop() {
    this.readyState = 'ended';
  }
}

class FakeMediaStream {
  readonly tracks = [new FakeMediaStreamTrack('audio'), new FakeMediaStreamTrack('video')];

  getTracks() {
    return this.tracks;
  }

  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === 'audio');
  }

  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === 'video');
  }
}

/** What Chromium's MediaRecorder reports once the stream has an audio track. */
let recorderMimeType = 'video/mp4;codecs=avc1,opus';

class FakeMediaRecorder extends EventTarget {
  static isTypeSupported(type: string) {
    return type === 'video/mp4';
  }

  readonly mimeType = recorderMimeType;

  start() {}

  stop() {
    const data = new Event('dataavailable') as Event & { data: Blob };

    data.data = new Blob(['clip bytes']);
    this.dispatchEvent(data);
    this.dispatchEvent(new Event('stop'));
  }
}

beforeEach(() => {
  recorderMimeType = 'video/mp4;codecs=avc1,opus';

  Object.defineProperty(window.navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: {
      getUserMedia: vi.fn(async () => new FakeMediaStream() as unknown as MediaStream),
      enumerateDevices: vi.fn(async () => []),
    },
  });

  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  // jsdom's HTMLMediaElement.play() throws "Not implemented".
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window.navigator as { mediaDevices?: unknown }).mediaDevices;
});

function renderControls(onRecordingFinished = vi.fn()) {
  const view = render(
    <DeviceLayoutProvider args={[]}>
      <div data-testid="capture">
        <Camera onRecordingFinished={onRecordingFinished}>
          <Camera.Feed />
          <Camera.DesktopControls />
        </Camera>
      </div>
    </DeviceLayoutProvider>,
  );

  return { ...view, onRecordingFinished };
}

async function recordClip() {
  const { onRecordingFinished } = renderControls();

  // The recorder needs the stream, which arrives after getUserMedia resolves.
  await waitFor(() => expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalled());
  await act(async () => {});

  // The record button is the first control. Found by place rather than by name,
  // so this checks the file and not the names the test above covers.
  const recordButton = () => within(screen.getByTestId('capture')).getAllByRole('button')[0];

  await act(async () => {
    fireEvent.click(recordButton());
  });
  await act(async () => {
    fireEvent.click(recordButton());
  });

  expect(onRecordingFinished).toHaveBeenCalledTimes(1);

  return onRecordingFinished.mock.calls[0][0] as File;
}

describe('Capture dialog controls', () => {
  it('names every round button for a screen reader', async () => {
    renderControls();

    await act(async () => {});

    const names = within(screen.getByTestId('capture'))
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label'));

    expect(names).toEqual([
      'Record video',
      'Capture picture',
      'Capture a thing',
      'Disable video',
      'Disable mic',
      'Swap camera',
    ]);
  });

  it('has no Settings button, since there are no capture settings for it to open', async () => {
    renderControls();

    await act(async () => {});

    const buttons = within(screen.getByTestId('capture')).getAllByRole('button');

    expect(buttons).toHaveLength(6);
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();
  });

  it('keeps the names in step with a toggled button', async () => {
    renderControls();

    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Disable mic' }));
    });

    expect(screen.getByRole('button', { name: 'Enable mic' })).toBeInTheDocument();
  });

  it('saves a video recorded with sound as video/mp4, without the codecs list', async () => {
    const file = await recordClip();

    expect(file.type).toBe('video/mp4');
    expect(file.name).toMatch(/^VID_[0-9A-Z]+\.mp4$/);
  });

  it('saves a Firefox-style webm recording as video/webm', async () => {
    recorderMimeType = 'video/webm;codecs=vp8,opus';

    const file = await recordClip();

    expect(file.type).toBe('video/webm');
    expect(file.name).toMatch(/\.webm$/);
  });
});
