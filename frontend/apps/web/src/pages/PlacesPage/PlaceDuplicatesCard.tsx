import { useState } from 'react';

import { useMutation, useQuery } from '@apollo/client/react';
import { useDeviceLayout } from '@ci/common';
import { AlertDialog, Badge, Button, Card } from '@ci/shadcn';
import { Merge } from '@ci/shadcn/icons';

import { gql } from '@/graphql';
import type { GetPlaceDuplicatesQuery } from '@/graphql/graphql';

/** Duplicate groups per page. Offset-based — the groups are recomputed per request. */
export const PLACE_DUPLICATE_PAGE_SIZE = 20;

export const GET_PLACE_DUPLICATES = gql(`
  query GetPlaceDuplicates($limit: Int, $offset: Int) {
    placeDuplicates(limit: $limit, offset: $offset) {
      totalCount
      hasMore
      groups {
        reason
        value
        totalPlaces
        places {
          id
          name
          description
          placeKind
          properties
          latitude
          longitude
        }
      }
    }
  }
`);

export const MERGE_PLACES = gql(`
  mutation MergePlaces($input: MergePlacesInput!) {
    mergePlaces(input: $input) {
      success
      place {
        id
        name
      }
      counts {
        events
        childPlaces
        relationshipsFrom
        relationshipsTo
      }
    }
  }
`);

export const REJECT_PLACE_DUPLICATES = gql(`
  mutation RejectPlaceDuplicates($placeIds: [ID!]!) {
    rejectPlaceDuplicates(placeIds: $placeIds)
  }
`);

type DuplicateGroup = GetPlaceDuplicatesQuery['placeDuplicates']['groups'][number];
type DuplicatePlace = DuplicateGroup['places'][number];

const DUPLICATE_REASON_LABELS: Record<DuplicateGroup['reason'], string> = {
  PLACE_ID: 'Same map place',
  NAME_PROXIMITY: 'Same name, within 150 m',
};

/** `properties` is free-form JSON any client can write, so a key is only text if it is a string. */
function textProperty(properties: Record<string, unknown>, key: string): string | null {
  const value = properties[key];

  return typeof value === 'string' ? value : null;
}

/** The one-line summary under a place's name: address, else coordinates, plus where it came from. */
function describePlace(place: DuplicatePlace): string {
  const properties = (place.properties ?? {}) as Record<string, unknown>;
  // Only the typed coordinates. The server fills them from location_point,
  // else from the numeric `lat`/`lng` or `geolocation` in properties
  // (PlaceEntity.loadPropertiesFromJsonb), so a place made by hand, which
  // keeps nothing in properties, still has them.
  const { latitude, longitude } = place;
  const where =
    textProperty(properties, 'address')?.trim() ||
    (latitude != null && longitude != null ? `${latitude.toFixed(5)}, ${longitude.toFixed(5)}` : null);

  return (
    [where, place.placeKind, textProperty(properties, 'source')?.replace(/_/g, ' ')]
      .filter(Boolean)
      .join(' · ') || '—'
  );
}

/**
 * A group is its members: two "Same name" clusters in different towns share
 * `value` (the name), and the server already drops a repeated member set.
 */
function groupKey(group: DuplicateGroup): string {
  return group.places
    .map((place) => place.id)
    .sort()
    .join(',');
}

/**
 * One duplicate-place suggestion and the two answers a person can give it.
 * Both stick: a merge tombstones the sources, and "not the same place" writes
 * every pair to `ci.entity_merge_blocks`, which the finder reads before it
 * proposes anything — otherwise the same group would come back on every load.
 */
function PlaceDuplicateGroupRow({
  group,
  onMerged,
}: {
  group: DuplicateGroup;
  onMerged: () => Promise<unknown>;
}) {
  const { isMobile } = useDeviceLayout();
  const [mergePlaces, { loading }] = useMutation(MERGE_PLACES);
  const [rejectDuplicates, { loading: rejecting }] = useMutation(REJECT_PLACE_DUPLICATES);
  const [pendingTargetId, setPendingTargetId] = useState<string | null>(null);
  const [mergeError, setMergeError] = useState<string | null>(null);

  const truncated = group.totalPlaces > group.places.length;
  const defaultTargetId = group.places[0]?.id ?? null;
  const pendingTarget = group.places.find((place) => place.id === pendingTargetId);

  const merge = async (targetId: string) => {
    const sourceIds = group.places.map((place) => place.id).filter((id) => id !== targetId);

    try {
      await mergePlaces({ variables: { input: { targetId, sourceIds } } });
      setPendingTargetId(null);
      setMergeError(null);
      await onMerged();
    } catch (error) {
      setMergeError(error instanceof Error ? error.message : 'The merge failed. Please try again.');
    }
  };

  const reject = async () => {
    try {
      await rejectDuplicates({ variables: { placeIds: group.places.map((place) => place.id) } });
      setMergeError(null);
      await onMerged();
    } catch (error) {
      setMergeError(error instanceof Error ? error.message : 'Could not record that. Please try again.');
    }
  };

  const others = group.places.length - 1;

  return (
    <div className="rounded-md border p-2.5 sm:p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <Merge className="h-4 w-4" />
        <span>
          {DUPLICATE_REASON_LABELS[group.reason]}:{' '}
          <span className="font-medium text-foreground">{group.value}</span>
        </span>
      </div>

      {truncated && (
        <div className="mb-2 text-xs text-muted-foreground">
          {`Showing ${group.places.length} of ${group.totalPlaces} places sharing this — merging affects only the ${group.places.length} shown.`}
        </div>
      )}

      <div className="flex flex-col gap-2">
        {group.places.map((place) => (
          <div key={place.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:gap-3">
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{place.name || 'Unnamed place'}</div>
              <div className="truncate text-sm text-muted-foreground">{describePlace(place)}</div>
            </div>

            <Button
              size="sm"
              variant="outline"
              className="shrink-0"
              disabled={loading}
              onClick={() => {
                setMergeError(null);
                setPendingTargetId(place.id);
              }}
            >
              {isMobile ? 'Keep this place' : 'Use as the kept place'}
            </Button>
          </div>
        ))}
      </div>

      <div className="mt-3 grid grid-cols-2 items-center gap-2 border-t pt-2 sm:flex sm:flex-wrap sm:justify-end sm:gap-3">
        {mergeError && pendingTargetId == null && (
          <span className="col-span-2 text-sm text-destructive">{mergeError}</span>
        )}
        <Button
          size="sm"
          variant="outline"
          className="w-full sm:w-auto"
          disabled={loading || rejecting}
          onClick={() => void reject()}
        >
          {rejecting ? 'Saving…' : isMobile ? 'Different places' : 'Not the same place'}
        </Button>
        <Button
          size="sm"
          className="w-full sm:w-auto"
          disabled={loading || rejecting || defaultTargetId == null}
          onClick={() => {
            if (defaultTargetId != null) {
              setMergeError(null);
              setPendingTargetId(defaultTargetId);
            }
          }}
        >
          {isMobile ? 'Merge places' : 'Merge into one place'}
        </Button>
      </div>

      <AlertDialog
        open={pendingTargetId != null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingTargetId(null);
          }
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>Merge into one place?</AlertDialog.Title>
            <AlertDialog.Description>
              {`Events, visits, things, receipts and home/work links from the other ${others === 1 ? 'place' : `${others} places`} will move onto "${pendingTarget?.name || 'Unnamed place'}". This cannot be undone from the UI.`}
            </AlertDialog.Description>
          </AlertDialog.Header>
          {mergeError && <div className="text-sm text-destructive">{mergeError}</div>}
          <AlertDialog.Footer>
            <AlertDialog.Cancel disabled={loading}>Cancel</AlertDialog.Cancel>
            <AlertDialog.Action
              variant="destructive"
              disabled={loading || pendingTargetId == null}
              onClick={(e) => {
                // Radix auto-closes on Action click; keep the dialog open so a
                // failure (or the in-flight state) stays visible.
                e.preventDefault();
                if (pendingTargetId != null) {
                  void merge(pendingTargetId);
                }
              }}
            >
              {loading ? 'Merging…' : 'Merge into one place'}
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog>
    </div>
  );
}

/**
 * "Possible duplicate places" for the Places page: the retroactive half of
 * place dedupe. Creation-time checks (provider place_id, snap cell, and same
 * name within 150 m) stop new twins; this card is how the ones that already
 * exist get folded. Renders nothing when there is nothing to review.
 */
export function PlaceDuplicatesCard({ onMerged }: { onMerged: () => Promise<unknown> }) {
  const { isMobile } = useDeviceLayout();
  const [pages, setPages] = useState(1);
  const [expandedMobile, setExpandedMobile] = useState(false);
  const { data, error, loading, refetch, fetchMore } = useQuery(GET_PLACE_DUPLICATES, {
    variables: { limit: PLACE_DUPLICATE_PAGE_SIZE, offset: 0 },
    notifyOnNetworkStatusChange: true,
  });

  const duplicates = data?.placeDuplicates;
  const groups = duplicates?.groups ?? [];
  const visibleGroups = isMobile && !expandedMobile ? groups.slice(0, 1) : groups;

  const loadMore = () => {
    setPages((current) => current + 1);

    void fetchMore({
      variables: { offset: pages * PLACE_DUPLICATE_PAGE_SIZE },
      updateQuery: (prev, { fetchMoreResult }) => {
        if (!fetchMoreResult?.placeDuplicates) {
          return prev;
        }

        const seen = new Set((prev.placeDuplicates?.groups ?? []).map(groupKey));

        return {
          placeDuplicates: {
            ...fetchMoreResult.placeDuplicates,
            groups: [
              ...(prev.placeDuplicates?.groups ?? []),
              ...fetchMoreResult.placeDuplicates.groups.filter((group) => !seen.has(groupKey(group))),
            ],
          },
        };
      },
    });
  };

  const handleMerged = async () => {
    setPages(1);
    setExpandedMobile(false);
    await Promise.all([refetch({ limit: PLACE_DUPLICATE_PAGE_SIZE, offset: 0 }), onMerged()]);
  };

  if (error) {
    return (
      <div className="text-sm text-muted-foreground">
        Duplicate suggestions are unavailable right now ({error.message}).
      </div>
    );
  }

  if (groups.length === 0) {
    return null;
  }

  return (
    <Card className="gap-0">
      <Card.Header className="p-3 pb-2 sm:p-6 sm:pb-3">
        <Card.Title className="flex items-center gap-2 text-base">
          <Merge className="h-4 w-4" />
          Possible duplicate places
          <Badge variant="secondary">{duplicates?.totalCount ?? 0}</Badge>
        </Card.Title>
        <Card.Description className="hidden sm:block">
          These places share a map identity, or the same name within 150 m of each other. Merge them to fold
          their events and links into one, or say they are different so they are not proposed again.
        </Card.Description>
      </Card.Header>
      <Card.Content className="flex max-h-[40em] flex-col gap-2 overflow-y-auto p-3 pt-0 sm:gap-3 sm:p-6 sm:pt-0">
        {visibleGroups.map((group) => (
          <PlaceDuplicateGroupRow key={groupKey(group)} group={group} onMerged={handleMerged} />
        ))}

        {isMobile && !expandedMobile && groups.length > 1 && (
          <Button variant="ghost" size="sm" className="self-start" onClick={() => setExpandedMobile(true)}>
            Show {groups.length - 1} more suggestions
          </Button>
        )}

        {duplicates?.hasMore && (!isMobile || expandedMobile) && (
          <div className="flex justify-center">
            {/* One page at a time: two pages in flight can land out of order,
                and the later one's hasMore wins. */}
            <Button variant="outline" size="sm" disabled={loading} onClick={loadMore}>
              Load more duplicate groups
            </Button>
          </div>
        )}

        <div className="text-center text-xs text-muted-foreground">
          {visibleGroups.length} of {duplicates?.totalCount ?? 0} groups shown
        </div>
      </Card.Content>
    </Card>
  );
}
