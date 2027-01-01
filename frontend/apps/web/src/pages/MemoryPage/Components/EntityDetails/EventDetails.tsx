import { useMutation, useQuery } from '@apollo/client/react';
import { MapPin } from '@ci/shadcn/icons';

import { formatEntityLabel, formatEventType } from '@/components/EntityFields';
import { SpatialPhotoActions } from '@/components/SpatialPhotoActions';
import { gql, useFragment } from '@/graphql';
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';
import type { DateTimeFormatter } from '@/lib/dateTimeFormat';

import { readCoordinates, readGeoJsonPoint } from '../../MapView/mapCoordinates';
import type { MemoryEntityOf } from '../../useEntityService';
import { EVENT_FRAGMENT } from '../EntityCard/EventCard';
import { eventDisplayTitle, formatBytes } from '../utils';

import { EntityDetailScaffold, EntityMedia, resolveStaticUrl } from './EntityDetailScaffold';
import { pickPageUrl } from './GenericDetails';
import { hasRichMedia, RichMediaCard } from './RichMediaCard';

/**
 * Fetched by the drawer alone, not folded into the shared card fragment: every
 * list, grid, timeline and map reads that fragment for a page of rows at a
 * time, and neither field is shown anywhere but here. `metadata` is the
 * connector's free-form JSON bag; `contents` is a sub-connection whose nodes
 * each resolve a player and a link preview. One event open in the drawer is
 * the only place either is wanted (as GET_COMMUNICATION_ATTACHMENTS).
 */
export const GET_EVENT_DRAWER_EXTRAS = gql(`
  query GetEventDrawerExtras($id: ID!) {
    node(id: $id) {
      __typename
      id
      ... on EventType {
        # The connector's catch-all for what has no column — for a social.like
        # event that is the liked Page's URL, which the drawer offers as a link.
        metadata
        eventType
        sourceId
        # What the event is about, for events that ARE a watch/listen/read: the
        # first linked content rows, with their resolved preview and player.
        contents(first: 3) {
          edges {
            node {
              id
              title
              contentUrl: url
              ...RichMediaData
            }
          }
        }
      }
    }
  }
`);

const UPDATE_EVENT = gql(`
  mutation UpdateEventDetail($input: UpdateEventInput!) {
    updateEvent(input: $input) {
      id
      title
      description
    }
  }
`);

type LocationProperties = {
  address?: string | null;
  [key: string]: unknown;
};

type EventLocationFields = {
  eventType?: string | null;
  locationName?: string | null;
  /** Every query that opens this drawer aliases `locationCoordinates` to this key. */
  mapCoordinates?: unknown;
};

type DetailItem = {
  label: string;
  value: string;
};

interface Props {
  entity: MemoryEntityOf<'EventType'>;
}

function formatDateTime(value: string | null | undefined, fmt: DateTimeFormatter): string | null {
  if (!value) {
    return null;
  }

  return fmt.tryDateTime(value, { dateStyle: 'medium', timeStyle: 'short' }, 'en-US') ?? value;
}

function formatDuration(start?: string | null, end?: string | null): string | null {
  if (!start || !end) {
    return null;
  }

  const startDate = new Date(start);
  const endDate = new Date(end);

  if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
    return null;
  }

  const minutes = Math.round((endDate.getTime() - startDate.getTime()) / 60000);

  if (minutes <= 0) {
    return null;
  }

  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  const parts: string[] = [];

  if (hours > 0) {
    parts.push(`${hours} hr${hours === 1 ? '' : 's'}`);
  }

  if (mins > 0) {
    parts.push(`${mins} min`);
  }

  return parts.join(' ');
}

function formatCoordinates(coords: { lat: number; lng: number } | null): string | null {
  return coords ? `${coords.lat.toFixed(6)}, ${coords.lng.toFixed(6)}` : null;
}

/** Only describe the source on the actual event point. Metadata is connector-controlled. */
function pinSource(metadata: unknown): string {
  if (!metadata || typeof metadata !== 'object' || !('location_source' in metadata)) {
    return '';
  }

  switch (metadata.location_source) {
    case 'approximate':
      return 'Estimated area from place lookup. Check the original location before relying on this pin.';
    case 'estimated':
      return 'Estimated from nearby activity. Check the original location before relying on this pin.';
    case 'geocoded':
      return 'Place lookup';
    case 'manual':
      return 'Typed coordinates';
    case 'user_matched':
      return 'Saved place lookup';
    case 'user_approximate':
      return 'Saved area estimate';
    default:
      return '';
  }
}

function DetailSection({ title, items }: { title: string; items: DetailItem[] }) {
  if (items.length === 0) {
    return null;
  }

  return (
    <section className="rounded-xl border border-border/60 bg-card/45 p-4 shadow-sm backdrop-blur">
      <div className="mb-3 flex items-center gap-2">
        <span className="flex size-8 items-center justify-center rounded-lg bg-sky-500/15 text-sky-300">
          <MapPin className="size-4" />
        </span>
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
      </div>

      <div className="flex flex-col divide-y divide-border/50">
        {items.map((item) => (
          <div
            key={item.label}
            className="grid grid-cols-[7rem_minmax(0,1fr)] gap-3 py-2 first:pt-0 last:pb-0"
          >
            <span className="text-xs text-muted-foreground">{item.label}</span>
            <span className="min-w-0 break-words text-sm text-foreground/90">{item.value}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function EventDetails({ entity }: Props) {
  const data = useFragment(EVENT_FRAGMENT, entity);
  const [updateEvent] = useMutation(UPDATE_EVENT);
  const fmt = useDateTimeFormat();
  const { data: extrasData } = useQuery(GET_EVENT_DRAWER_EXTRAS, {
    variables: { id: entity.id },
    fetchPolicy: 'cache-first',
  });
  const extras = extrasData?.node?.__typename === 'EventType' ? extrasData.node : null;

  const props = (data.location?.properties ?? {}) as LocationProperties;
  const eventFields = entity as EventLocationFields;
  const eventType = extras?.eventType ?? eventFields.eventType;
  // The event's own point first (a photo's GPS fix), then the linked place's,
  // which is the order the map pin uses. An event can be linked to a place
  // without a point of its own. The place's typed latitude/longitude come from
  // its location_point at full precision. The `lat`/`lng` in its properties
  // are snapped to 3 decimals for geocoded places and missing for hand-made
  // ones, so they are only the last resort (as in PlaceDetails).
  const point = readGeoJsonPoint(eventFields.mapCoordinates);
  const coordinates =
    point ??
    readCoordinates({ latitude: data.location?.latitude, longitude: data.location?.longitude }) ??
    readCoordinates(props);
  const locationItems: DetailItem[] = [
    { label: 'Place', value: data.location?.name ?? data.locationName ?? eventFields.locationName ?? '' },
    // The bag is free-form JSON. An object here would crash the render.
    { label: 'Address', value: typeof props.address === 'string' ? props.address : '' },
    { label: 'Coordinates', value: formatCoordinates(coordinates) ?? '' },
    { label: 'Pin source', value: point ? pinSource(extras?.metadata) : coordinates ? 'Linked place' : '' },
    // Nothing else from the place's properties. The rest of that bag is the
    // pipeline's bookkeeping (`promote`, `source`, `place_id`, `type`) and
    // listing it printed raw JSON in the drawer.
  ].filter((item) => item.value);

  // Photo/video events: the ORIGINAL is what renders (a 300px PREVIEW upscaled
  // into the sheet reads as blur on any large screen), with the preview passed
  // alongside so EntityMedia can paint it during the original's download.
  // Videos play inline from the server's browser-playable rendition when
  // one exists (playbackUrl — the H.264 PLAYBACK variant made for HEVC and
  // other codecs browsers cannot be relied on to decode), else from the
  // original, with the preview as their poster and as the still that stays
  // up when the browser cannot decode the stream (see EntityMedia). The
  // original remains the "open or save" target either way. Resolved
  // server-side via the linked file; null for non-media events, which render
  // no media block.
  const isVideo = data.mediaContentType?.startsWith('video/') ?? false;
  const playbackSrc = isVideo ? resolveStaticUrl(data.playbackUrl) : null;
  const mediaSrc = playbackSrc ?? resolveStaticUrl(data.mediaUrl ?? data.previewUrl);
  const mediaContentType = playbackSrc
    ? (data.playbackContentType ?? data.mediaContentType)
    : data.mediaContentType;
  const mediaPreviewSrc = resolveStaticUrl(data.previewUrl);
  const originalHref = isVideo ? resolveStaticUrl(data.mediaUrl) : null;
  const dimensions = data.mediaWidth && data.mediaHeight ? `${data.mediaWidth} × ${data.mediaHeight}` : null;

  // A watch / listen / read event is ABOUT its content row: when that row has
  // a resolved preview or a player, the drawer leads with it (poster, facts,
  // click-to-play) rather than with a bare title and two timestamps.
  const richContent = (extras?.contents?.edges ?? [])
    .map((edge) => edge.node)
    .find((node) => hasRichMedia(node));

  const title = eventDisplayTitle({
    title: data.title,
    startTime: data.startTime,
    locationName: data.locationName ?? data.location?.name,
    mediaContentType: data.mediaContentType,
    eventType,
  });

  // The thing the event is ABOUT, when it lives on another service: a
  // connector stamps the source's own page URL into `metadata` (a liked
  // Facebook Page's `page_url`, a post's `permalink_url`). The related
  // entity's relationship card is the in-app way there; this is the way OUT,
  // and it opens a new tab like every other off-appliance link in the drawer.
  const pageUrl = pickPageUrl((extras?.metadata ?? {}) as Record<string, unknown>);

  return (
    <EntityDetailScaffold
      entity={entity}
      title={title || 'Event'}
      subtitle="Event"
      taggable
      media={
        mediaSrc ? (
          <EntityMedia
            src={mediaSrc}
            previewSrc={mediaPreviewSrc}
            contentType={mediaContentType}
            alt={title}
            fallbackHref={originalHref}
          />
        ) : richContent ? (
          <RichMediaCard content={richContent} title={richContent.title} url={richContent.contentUrl} />
        ) : undefined
      }
      editFields={[
        { key: 'title', label: 'Title', value: data.title ?? '' },
        { key: 'description', label: 'Description', value: data.description ?? '', multiline: true },
      ]}
      onSave={async (values) => {
        await updateEvent({
          variables: {
            input: { id: entity.id, title: values.title, description: values.description },
          },
        });
      }}
      metaItems={[
        { label: 'Source', value: formatEntityLabel(data.sourceSystem) },
        { label: 'Starts', value: formatDateTime(data.startTime, fmt) },
        { label: 'Ends', value: formatDateTime(data.endTime, fmt) },
        { label: 'Duration', value: formatDuration(data.startTime, data.endTime) },
        { label: 'Type', value: formatEventType(eventType) },
        {
          label: 'Link',
          value: pageUrl ? (
            <a
              href={pageUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="break-all text-primary hover:underline"
            >
              {pageUrl}
            </a>
          ) : null,
        },
        { label: 'Media type', value: data.mediaContentType },
        { label: 'Dimensions', value: dimensions },
        { label: 'Size', value: data.mediaSize != null ? formatBytes(data.mediaSize) : null },
      ]}
      detailSections={
        <>
          <SpatialPhotoActions
            event={{
              ...data,
              eventType,
              sourceId: extras?.sourceId,
              metadata: extras?.metadata,
            }}
          />
          <DetailSection title="Location" items={locationItems} />
        </>
      }
      rawData={data}
    />
  );
}
