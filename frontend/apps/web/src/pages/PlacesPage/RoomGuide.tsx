import { useEffect, useRef, useState } from 'react';

import { listSpeechVoices, speakText, stopSpeaking } from '@ci/common/src/utils/speech';
import { Button } from '@ci/shadcn';

import type { Comparison } from './comparisonEvidence';
import { isUploadTime, visitDate, type Visit } from './visitImport';

interface Props {
  comparison: Comparison;
  preview?: boolean;
}
type Change = Comparison['changes'][number];
const metres = (n: number) => Number(n.toFixed(3)) + ' m';
const observation = (v: Visit, id: string) => v.objects.find((o) => o.objectId === id);

function summary(item: Change, uploads: boolean) {
  switch (item.status) {
    case 'only_before':
      if (uploads) {
        return 'Only record A includes this object. Record B may have missed it.';
      }

      return 'Only the earlier visit recorded this object. The later scan may have missed it.';
    case 'only_after':
      if (uploads) {
        return 'Only record B includes this object. Record A may have missed it.';
      }

      return 'Only the later visit recorded this object. It may have been missed earlier.';
    case 'unverified':
      return 'I cannot verify this match or measure its movement.';
    case 'within_error':
      return 'The difference is within the measurement threshold.';
    case 'moved':
      return (
        'The two measured positions are ' +
        item.distanceM!.toFixed(2) +
        ' m apart. The time of movement is unknown.'
      );
  }
}

function records(item: Change, before: Visit, after: Visit) {
  const evidence = [before, after].flatMap((visit, i) => {
    const sighting = observation(visit, item.objectId);
    if (!sighting) {
      return [];
    }

    return [
      (i === 0 ? 'Record A' : 'Record B') +
        (sighting.confirmed ? ' confirms the object.' : ' has an unconfirmed match.'),
    ];
  });

  return evidence.join(' ') + ' The last sighting and current position are unknown.';
}

// Local speech is opt-in and limited to the native, offline-capable plugin. Do not
// route file contents, labels or room descriptions to browser speech or a model.
function LocalVoice({ text }: { text: string }) {
  const [voice, setVoice] = useState('');
  const [playing, setPlaying] = useState(false);
  const pending = useRef<symbol | null>(null);
  const stop = () => {
    if (pending.current) {
      pending.current = null;
      void stopSpeaking();
    }

    setPlaying(false);
  };

  useEffect(() => {
    let mounted = true;
    void listSpeechVoices('en-US').then((voices) => {
      if (mounted) {
        setVoice(
          voices.find((v) => v.offline === true && /^en(?:-|$)/i.test(v.language) && v.id.trim())?.id ?? '',
        );
      }
    });
    const hide = () => {
      if (document.hidden) {
        stop();
      }
    };

    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', stop);

    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', stop);
      if (pending.current) {
        pending.current = null;
        void stopSpeaking();
      }
    };
  }, []);
  if (!voice) {
    return null;
  }

  return (
    <Button
      type="button"
      variant="outline"
      onClick={() => {
        if (pending.current) {
          stop();

          return;
        }

        if (document.hidden) {
          return;
        }

        const request = Symbol();
        pending.current = request;
        setPlaying(true);
        void speakText(text.replace(/[<>]/g, ' '), {
          language: 'en-US',
          voiceId: voice,
          requireOfflineVoice: true,
          interrupt: false,
        }).then(() => {
          if (pending.current === request) {
            pending.current = null;
            setPlaying(false);
          }
        });
      }}
    >
      {playing ? 'Stop speaking' : 'Read on this device'}
    </Button>
  );
}

function Plan({ before, after, objectId }: { before: Visit; after: Visit; objectId: string }) {
  if (!before.aligned || !after.aligned || !before.frameId || before.frameId !== after.frameId) {
    return <p>No shared room frame. Compare the dates and source records instead.</p>;
  }

  const readings = [before, after].map((v) => observation(v, objectId));
  if (readings.some((o) => o && !o.confirmed)) {
    return <p>Check the object identity before plotting its positions.</p>;
  }

  const positions = [...before.objects, ...after.objects].flatMap((o) => (o.positionM ? [o.positionM] : []));
  if (!readings.some((o) => o?.positionM)) {
    return <p>No measured position for this object.</p>;
  }

  const xs = positions.map((p) => p[0]),
    zs = positions.map((p) => p[2]);
  const left = Math.min(...xs),
    top = Math.min(...zs);
  const w = Math.max(...xs) - left,
    h = Math.max(...zs) - top;
  const span = Math.max(1, w, h);
  const scale = 144 / span;

  return (
    <figure className="rounded-md bg-muted p-2">
      <svg
        viewBox="0 0 240 180"
        className="mx-auto w-full max-w-xs"
        role="img"
        aria-label="Top view of the two recorded positions"
      >
        {Array.from({ length: 9 }, (_, i) => (
          <path
            key={i}
            stroke="currentColor"
            opacity=".15"
            d={'M' + (48 + 18 * i) + ' 18v144 M48 ' + (18 + 18 * i) + 'h144'}
          />
        ))}
        {readings.map(
          (item, i) =>
            item?.positionM && (
              <circle
                key={i}
                cx={120 + (item.positionM[0] - left - w / 2) * scale}
                cy={90 + (item.positionM[2] - top - h / 2) * scale}
                r={i === 0 ? 10 : 5}
                stroke="currentColor"
                strokeWidth="2"
                fill={i === 0 ? 'none' : 'currentColor'}
              />
            ),
        )}
      </svg>
      <figcaption>
        {isUploadTime(before) || isUploadTime(after)
          ? 'Ring · record A. Dot · record B.'
          : 'Ring · earlier. Dot · later.'}{' '}
        Grid {metres(span / 8)}. X points right and Z points down. Height is listed below.
      </figcaption>
    </figure>
  );
}

// Never put a photo, URL, capture metadata or unmeasured sighting in the visit payload.
function PhotoCheck({ label }: { label: string }) {
  const [photo, setPhoto] = useState('');
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!photo) {
      return;
    }

    const clear = () => setPhoto('');
    window.addEventListener('pagehide', clear);

    return () => {
      URL.revokeObjectURL(photo);
      window.removeEventListener('pagehide', clear);
    };
  }, [photo]);

  return (
    <div>
      {(['library', 'camera'] as const).map((source) => (
        <label key={source} className="flex flex-col gap-1">
          {source === 'camera' ? 'Take a reference photo' : 'Check against a photo on this device'}
          <input
            type="file"
            className="min-w-0 max-w-full"
            accept="image/jpeg,image/png,image/webp"
            capture={source === 'camera' ? 'environment' : undefined}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) {
                return;
              }

              const valid =
                ['image/jpeg', 'image/png', 'image/webp'].includes(file.type) &&
                file.size > 0 &&
                file.size <= 16 * 1024 * 1024;
              setError(!valid);
              setPhoto(valid ? URL.createObjectURL(file) : '');
            }}
          />
        </label>
      ))}
      <p>Temporary reference only. It is never attached to a visit. Keep the original on your device.</p>
      {error && <p role="alert">Choose a readable JPEG, PNG or WebP up to 16 MB.</p>}
      {photo && (
        <>
          <img
            src={photo}
            alt={'Local reference for ' + label}
            className="my-2 max-h-64 max-w-full rounded-md object-contain"
            onError={() => {
              setPhoto('');
              setError(true);
            }}
          />
          <Button type="button" variant="outline" onClick={() => setPhoto('')}>
            Remove reference
          </Button>
        </>
      )}
    </div>
  );
}

function GuideBody({ comparison: { changes, before, after }, preview }: Props) {
  const [selected, choose] = useState('');
  const [last, setLast] = useState(false);
  const [detailed, setDetailed] = useState(false);
  const item =
    changes.find((c) => c.objectId === selected) ?? changes.find((c) => c.status === 'moved') ?? changes[0];
  if (!item) {
    return <p>There are no sightings in these visits.</p>;
  }

  const uploads = isUploadTime(before) || isUploadTime(after);
  const latest = observation(after, item.objectId) ? after : before;
  const match = observation(latest, item.objectId);
  const answer = last
    ? uploads
      ? records(item, before, after)
      : match?.confirmed
        ? 'Last recorded in ' +
          latest.roomName +
          ' on ' +
          visitDate(latest) +
          '. Its current position is unknown.'
        : 'The identity in the latest record is unconfirmed.'
    : summary(item, uploads);
  const detail = uploads
    ? ' Record A · ' + visitDate(before) + '. Record B · ' + visitDate(after) + '.'
    : ' Compared ' + visitDate(before) + ' and ' + visitDate(after) + '.';
  const reply = item.label + ' · ' + answer + (detailed ? detail : '');

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg border p-3 text-sm">
      {preview && (
        <p>Local preview only. Check the source and matches. This preview does not save anything.</p>
      )}
      <label>
        Recorded object
        <select
          className="min-h-11 w-full min-w-0 rounded-md border border-input bg-background px-2"
          value={item.objectId}
          onChange={(e) => choose(e.target.value)}
        >
          {changes.map((c, i) => (
            <option key={c.objectId} value={c.objectId}>
              {i + 1}. {c.label}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" aria-pressed={!last} onClick={() => setLast(false)}>
          What changed?
        </Button>
        <Button type="button" variant="outline" aria-pressed={last} onClick={() => setLast(true)}>
          {uploads ? 'Which records show it?' : 'When was it last seen?'}
        </Button>
      </div>
      <div className="flex items-start gap-2 rounded-md bg-muted p-3">
        <span
          aria-hidden="true"
          className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground"
        >
          {detailed ? 'S' : 'C'}
        </span>
        <div className="min-w-0 break-words">
          <strong>{detailed ? 'Surveyor' : 'Companion'}</strong>
          <p aria-live="polite">{reply}</p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={() => setDetailed(!detailed)}>
          {detailed ? 'Use Companion' : 'Use Surveyor'}
        </Button>
        <LocalVoice key={item.objectId + reply} text={reply} />
      </div>
      <Plan before={before} after={after} objectId={item.objectId} />
      {[before, after].map((v, i) => {
        const o = observation(v, item.objectId);

        return (
          <div key={v.visitId} className="break-words">
            <strong>
              {(uploads ? ['Record A', 'Record B'] : ['Earlier', 'Later'])[i]} · {visitDate(v)} · Revision{' '}
              {v.revision}
            </strong>
            <p>
              {!o
                ? 'No sighting'
                : !o.positionM
                  ? 'No recorded coordinates'
                  : 'X / Y / Z · ' +
                    o.positionM.map(metres).join(' / ') +
                    (o.accuracyM === null ? ' · unknown accuracy' : ' · ±' + metres(o.accuracyM))}
            </p>
            <p>{o?.evidenceId ? 'Evidence ' + o.evidenceId : 'No evidence reference'}</p>
          </div>
        );
      })}
      <PhotoCheck key={item.objectId} label={item.label} />
    </div>
  );
}

export function RoomGuide(props: Props) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button type="button" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Close room guide' : 'Ask about an object'}
      </Button>
      {open && <GuideBody {...props} />}
    </>
  );
}
