import { useEffect, useRef, useState } from 'react';

import { Button } from '@ci/shadcn';
import { Camera } from '@ci/shadcn/icons';

interface Props {
  onCapture: (page: Blob) => void;
  onClose: () => void;
}

// The ordinary desktop camera sends frames to the media uploader. A paper
// draft must stay local, so use a short video-only stream and a single still.
export function CameraView({ onCapture, onClose }: Props) {
  const view = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(false);
  const [taking, setTaking] = useState(false);
  useEffect(() => {
    let active = true;
    let stream: MediaStream | undefined;
    const video = view.current;
    const stop = () => {
      if (stream === streamRef.current) {
        streamRef.current = null;
      }

      stream?.getTracks().forEach((track) => track.stop());
      stream = undefined;
    };

    const hidden = () => {
      if (document.hidden) {
        stop();
        onClose();
      }
    };

    document.addEventListener('visibilitychange', hidden);
    async function open() {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } },
          audio: false,
        });
        if (!video || !active || document.hidden) {
          stop();

          return;
        }

        streamRef.current = stream;
        video.srcObject = stream;
        await video.play();
      } catch {
        stop();
        if (active) {
          setError(true);
        }
      }
    }

    void open();

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', hidden);
      stop();
      if (video) {
        video.srcObject = null;
      }
    };
  }, [onClose]);

  function capture() {
    const video = view.current;
    if (!video || taking || !video.videoWidth || !streamRef.current) {
      return;
    }

    setTaking(true);
    const source = streamRef.current;
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 2200 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    try {
      const context = canvas.getContext('2d');
      if (!context) {
        throw new Error('Canvas unavailable');
      }

      context.drawImage(video, 0, 0, canvas.width, canvas.height);
    } catch {
      source.getTracks().forEach((track) => track.stop());
      setError(true);

      return;
    }

    source.getTracks().forEach((track) => track.stop());
    canvas.toBlob(
      (blob) => {
        if (!view.current || document.hidden || streamRef.current !== source) {
          return;
        }

        if (blob) {
          onCapture(blob);
        } else {
          setError(true);
        }
      },
      'image/jpeg',
      0.9,
    );
  }

  return (
    <section className="space-y-3">
      <video
        ref={view}
        aria-label="Live page preview"
        muted
        playsInline
        className={error ? 'hidden' : 'w-full rounded-lg bg-muted'}
        onLoadedData={() => setReady(true)}
      />
      {error ? (
        <p role="alert">Camera unavailable. Check permission or choose photos instead.</p>
      ) : (
        <Button className="min-h-11 w-full" disabled={!ready || taking} onClick={capture}>
          <Camera />
          Capture page
        </Button>
      )}
      <Button variant="outline" className="min-h-11 w-full" onClick={onClose}>
        Close camera
      </Button>
    </section>
  );
}
