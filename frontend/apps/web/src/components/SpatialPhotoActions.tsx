import { useState } from 'react';

import { getWebOrigin, GlobalUID, isNativePlatform, isTauriPlatform, openExternalUrl } from '@ci/common';
import { Button } from '@ci/shadcn';
import { Link } from 'react-router-dom';

import { readPersistedPortalUrl } from '@/pages/DeviceConnectPage/portal-client';

type PhotoEvent = {
  id: string;
  mediaUrl?: string | null;
  mediaContentType?: string | null;
  eventType?: string | null;
  sourceSystem?: string | null;
  sourceId?: string | null;
  metadata?: unknown;
};

function eventId(gid: string) {
  try {
    const id = GlobalUID.parse('event', gid);

    return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id) &&
      GlobalUID.encode('event', id) === gid
      ? id
      : null;
  } catch {
    return null;
  }
}

function webOrigin(raw: string) {
  try {
    const url = new URL(raw);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
      return null;
    }

    return raw === url.origin || raw === url.origin + '/' ? url.origin : null;
  } catch {
    return null;
  }
}

/** Links are rebuilt from the configured Portal and the paired Memory, never a connector's share_url. */
function portalLink(target: { event: string } | { asset: string }) {
  // A private web deployment knows its issuer before a fresh device has any
  // browser storage. Native shells keep using their chosen Portal account.
  const configured =
    isNativePlatform() || isTauriPlatform() ? undefined : import.meta.env.VITE_SPATIAL_PORTAL;
  const portal = webOrigin(configured || readPersistedPortalUrl());
  const memory = webOrigin(getWebOrigin());

  return portal && memory ? portal + '/spatial-photo#' + new URLSearchParams({ memory, ...target }) : null;
}

function originalEvents(refs: unknown) {
  const ids = new Set<string>();
  if (Array.isArray(refs)) {
    for (const ref of refs) {
      if (typeof ref !== 'string' || !ref.startsWith('memory-event:')) {
        continue;
      }

      const id = eventId(ref.slice('memory-event:'.length));
      if (id) {
        ids.add(id);
      }
    }
  }

  return [...ids];
}

export function SpatialPhotoActions({ event }: { event: PhotoEvent }) {
  const [failed, setFailed] = useState(false);
  const [copy, setCopy] = useState<{ href: string; message: string }>();
  const saved = event.eventType === 'spatial.postcard' && event.sourceSystem === 'photo_time_machine';
  const metadata = event.metadata as Record<string, unknown> | null;
  const id = eventId(event.id);
  let href: string | null;

  if (
    saved &&
    event.sourceId &&
    /^a_[0-9a-f]{16}$/.test(event.sourceId) &&
    event.sourceId === metadata?.asset_id
  ) {
    href = portalLink({ asset: event.sourceId });
  } else if (
    !saved &&
    id &&
    event.mediaUrl &&
    /^(image|video)\/[^/\s]+$/i.test(event.mediaContentType ?? '')
  ) {
    href = portalLink({ event: id });
  } else {
    return null;
  }

  const originals = saved ? originalEvents(metadata?.source_memory_refs) : [];
  if (!href && !originals.length) {
    return null;
  }

  return (
    <section className="flex flex-wrap items-center gap-3 py-2" aria-label="Photo Time Machine">
      {href && (
        <Button asChild className="min-h-12 w-full sm:w-auto">
          <a
            href={href}
            rel="noreferrer"
            onClick={(e) => {
              if (isNativePlatform() || isTauriPlatform()) {
                e.preventDefault();
                setFailed(false);
                void openExternalUrl(e.currentTarget.href).catch(() => setFailed(true));
              }
            }}
          >
            {saved ? 'Open spatial photo' : 'Create spatial photo'}
          </a>
        </Button>
      )}
      {saved &&
        href?.startsWith('https://') &&
        webOrigin(getWebOrigin())?.startsWith('https://') &&
        typeof navigator.clipboard?.writeText === 'function' && (
          <Button
            variant="outline"
            className="min-h-12 w-full sm:w-auto"
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(href);
                setCopy({ href, message: 'Private link copied. Sign in on the other device to open it.' });
              } catch {
                setCopy({ href, message: 'Could not copy. Open the spatial photo to continue in Portal.' });
              }
            }}
          >
            Copy private link
          </Button>
        )}
      {copy && copy.href === href && (
        <p role="status" className="w-full text-sm">
          {copy.message}
        </p>
      )}
      {originals.map((original, index) => (
        <Link
          key={original}
          className="inline-flex min-h-12 items-center px-2 text-sm font-medium text-primary underline underline-offset-4"
          to={'/events/' + original}
        >
          {originals.length === 1 ? 'View original memory' : 'View source ' + (index + 1)}
        </Link>
      ))}
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          Could not open the browser. Try the link again.
        </p>
      )}
    </section>
  );
}
