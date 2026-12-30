import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CameraView } from './CameraView';

describe('document camera', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function start(delayed = false) {
    const stop = vi.fn();
    const stream = { getTracks: () => [{ stop }] };
    let grant!: () => void;
    const permission = new Promise<typeof stream>((resolve) => {
      grant = () => resolve(stream);
    });
    if (!delayed) {
      grant();
    }

    const getUserMedia = vi.fn(() => permission);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const close = vi.fn();
    const capture = vi.fn();
    const view = render(<CameraView onClose={close} onCapture={capture} />);

    return { getUserMedia, play, stop, grant, close, capture, view };
  }

  it('asks only for video and stops all tracks when the document is hidden', async () => {
    const { getUserMedia, play, stop, close, capture } = start();
    await waitFor(() => expect(play).toHaveBeenCalled());
    expect(getUserMedia).toHaveBeenCalledWith(
      expect.objectContaining({ audio: false, video: expect.any(Object) }),
    );
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(capture).not.toHaveBeenCalled();
  });

  it('releases a stream granted after leaving the page', async () => {
    const { grant, view, stop, play } = start(true);
    view.unmount();
    await act(async () => grant());
    expect(stop).toHaveBeenCalledOnce();
    expect(play).not.toHaveBeenCalled();
  });

  it('releases the camera when encoding is unavailable', async () => {
    const { stop, play, capture } = start();
    await waitFor(() => expect(play).toHaveBeenCalled());
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const video = screen.getByLabelText('Live page preview');
    Object.defineProperties(video, { videoWidth: { value: 200 }, videoHeight: { value: 150 } });
    fireEvent.loadedData(video);
    fireEvent.click(screen.getByRole('button', { name: 'Capture page' }));
    expect(stop).toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeVisible();
  });
});
