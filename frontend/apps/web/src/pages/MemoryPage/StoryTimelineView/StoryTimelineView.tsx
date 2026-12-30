import { useCallback, useEffect, useMemo, useState } from 'react';

import { Archive } from '@ci/shadcn/icons';
import { Link, useSearchParams } from 'react-router-dom';

import { useAnswersFromDevice } from '@/api/powersync/deviceFallback';
import { TimelineJsHost } from '@/components/TimelineJs';
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';

import {
  Empty,
  ErrorState,
  MemoryEmptyState,
  TimelineSkeleton,
  ViewCrashBoundary,
  formatLoadedCount,
  getEntityTimestamp,
  isChronologicalSort,
} from '../Components';
import { countActiveFilters } from '../Components/ExplorerToolbar/filterParams';
import { isDimensionActive, paramsForMemoryView } from '../Components/ExplorerToolbar/viewFilterSupport';
import { LocalListView } from '../LocalListView';
import { useEntityService } from '../useEntityService';

import {
  buildMemoryTimelineData,
  isTimelineFilling,
  MEMORY_TIMELINE_BUFFER_FETCH_CAP,
  MEMORY_TIMELINE_FETCH_CAP,
  MEMORY_TIMELINE_FILTERED_FETCH_CAP,
  MEMORY_TIMELINE_MAX_SLIDES,
  shouldPrefetchBuffer,
} from './entitiesToTimeline';

const TITLE_SLIDE_ID = 'memory-title';

/**
 * The timeline tab. When the Memory server does not answer and this phone has a
 * synced replica, it renders the device's records in time order as a list
 * (LocalListView) rather than the TimelineJS deck: the deck is built from the
 * appliance's hydrated entities and their media, none of which the phone holds.
 * See api/powersync/deviceFallback.ts.
 */
export function StoryTimelineView() {
  const [searchParams] = useSearchParams();
  const offline = useAnswersFromDevice();

  if (offline) {
    return <LocalListView sort={searchParams.get('sortOrder') === 'asc' ? 'oldest' : 'newest'} />;
  }

  return <OnlineStoryTimelineView />;
}

function OnlineStoryTimelineView() {
  const [searchParams] = useSearchParams();
  const filteredBrowse = countActiveFilters(searchParams) > 0 || Boolean(searchParams.get('search')?.trim());
  const dateFiltered = isDimensionActive(searchParams, 'date');
  const chronological = isChronologicalSort(
    searchParams.get('sortBy'),
    Boolean(searchParams.get('search')?.trim()),
  );
  const nextPageDirection: 'older' | 'newer' = searchParams.get('sortOrder') === 'asc' ? 'newer' : 'older';
  const sessionKey = searchParams.toString();

  const [
    { data, loading, loadingMore, hasNextPage, loadMore, error, refetch, totalCount },
    { setActiveEntity },
  ] = useEntityService();
  const fmt = useDateTimeFormat();
  const [focusId, setFocusId] = useState<string | null>(null);

  useEffect(() => {
    setFocusId(null);
  }, [sessionKey]);

  const datedCount = useMemo(
    () => data.filter((entity) => getEntityTimestamp(entity) != null).length,
    [data],
  );

  const fetchCap = dateFiltered ? MEMORY_TIMELINE_FILTERED_FETCH_CAP : MEMORY_TIMELINE_FETCH_CAP;

  // Date filter: pull every page in the closed range so the deck can start at
  // the beginning. Unfiltered: fill an initial window around now, then keep a
  // moving buffer as the user walks the axis.
  useEffect(() => {
    if (error || loading || loadingMore || !hasNextPage) {
      return;
    }

    if (dateFiltered) {
      if (data.length >= fetchCap) {
        return;
      }

      loadMore();

      return;
    }

    if (datedCount >= MEMORY_TIMELINE_MAX_SLIDES || data.length >= fetchCap) {
      return;
    }

    loadMore();
  }, [data.length, dateFiltered, datedCount, error, fetchCap, hasNextPage, loadMore, loading, loadingMore]);

  const {
    data: deck,
    startAtSlide,
    datedCount: datedInDeck,
    focusIndex,
  } = useMemo(
    () =>
      buildMemoryTimelineData(data, fmt, new Date(), {
        anchor: dateFiltered ? 'range-start' : 'now',
        focusId: dateFiltered ? null : focusId,
      }),
    [data, fmt, dateFiltered, focusId],
  );

  const filling = isTimelineFilling({
    error: Boolean(error),
    loading,
    hasNextPage,
    dataLength: data.length,
    datedCount,
    dateFiltered,
    fetchCap,
  });

  useEffect(() => {
    if (error || dateFiltered || filling || !chronological) {
      return;
    }

    if (loading || loadingMore || !hasNextPage) {
      return;
    }

    if (data.length >= MEMORY_TIMELINE_BUFFER_FETCH_CAP) {
      return;
    }

    if (
      shouldPrefetchBuffer({
        focusIndex,
        datedCount: datedInDeck,
        hasNextPage,
        nextPageDirection,
      })
    ) {
      loadMore();
    }
  }, [
    chronological,
    data.length,
    dateFiltered,
    datedInDeck,
    error,
    filling,
    focusIndex,
    hasNextPage,
    loadMore,
    loading,
    loadingMore,
    nextPageDirection,
  ]);

  const slideEntityId = useCallback(
    (uniqueId: string) => {
      if (uniqueId === TITLE_SLIDE_ID || uniqueId === deck.title.unique_id) {
        return deck.events[0]?.unique_id ?? null;
      }

      return uniqueId;
    },
    [deck.events, deck.title.unique_id],
  );

  const focusEntity = useCallback(
    (entityId: string) => {
      const entity = data.find((item) => item.id === entityId);
      if (entity) {
        setActiveEntity(entity);
      }
    },
    [data, setActiveEntity],
  );

  // Next/previous and keyboard only move the axis. Opening the shared detail
  // drawer is a separate gesture (click the slide or a time-axis marker).
  const handleSlideChange = useCallback(
    (uniqueId: string) => {
      const entityId = slideEntityId(uniqueId);
      if (entityId) {
        setFocusId(entityId);
      }
    },
    [slideEntityId],
  );

  const handleSlideOpen = useCallback(
    (uniqueId: string) => {
      const entityId = slideEntityId(uniqueId);
      if (!entityId) {
        return;
      }

      setFocusId(entityId);
      focusEntity(entityId);
    },
    [focusEntity, slideEntityId],
  );

  if (filling) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-list-scroll="">
        <TimelineSkeleton count={5} />
      </div>
    );
  }

  if (error && (data.length === 0 || deck.events.length === 0)) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-list-scroll="">
        <ErrorState onRetry={refetch} />
      </div>
    );
  }

  if (data.length === 0) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-list-scroll="">
        <MemoryEmptyState filtered={filteredBrowse} />
      </div>
    );
  }

  const matchCount = formatLoadedCount({
    loaded: data.length,
    totalCount,
    loadingMore: !error && loadingMore,
    hasNextPage,
    showMatchUnit: true,
  });
  const listLink = (
    <Link
      className="shrink-0 font-medium text-primary underline"
      to={{ search: paramsForMemoryView(searchParams, 'list').toString() }}
    >
      {hasNextPage ? 'See more in List' : 'View results in List'}
    </Link>
  );

  if (deck.events.length === 0) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2 text-center" data-list-scroll="">
        <Empty title="No dated memories in the loaded results" description={matchCount} icon={Archive} />
        {listLink}
      </div>
    );
  }

  return (
    <div
      className="relative flex h-full min-h-[32rem] flex-1 flex-col overflow-hidden rounded-xl border bg-card"
      data-testid="memory-timeline"
    >
      <ViewCrashBoundary
        resetKey={sessionKey}
        fallback={(retry) => (
          <ErrorState description="The timeline could not stay open. Try again." onRetry={retry} />
        )}
      >
        <TimelineJsHost
          data={deck}
          startAtSlide={startAtSlide}
          sessionKey={sessionKey}
          onSlideChange={handleSlideChange}
          onSlideOpen={handleSlideOpen}
          className="memory-story-timeline min-h-[29rem] flex-1"
        />
      </ViewCrashBoundary>

      <div className="z-20 flex shrink-0 items-center justify-between gap-3 border-t border-border/60 bg-muted/20 px-3 py-2 text-[11px] text-muted-foreground device:pointer-events-none device:absolute device:bottom-4 device:left-1/2 device:w-max device:max-w-[95%] device:-translate-x-1/2 device:justify-center device:border-0 device:bg-transparent device:px-0 device:py-0 device:text-xs">
        <span className="min-w-0 truncate device:hidden">Swipe or use arrows · tap an event to open</span>
        <div className="pointer-events-auto flex min-w-0 items-center gap-2 text-center device:rounded-md device:border device:border-border device:bg-card/90 device:px-3 device:py-1.5 device:shadow-md">
          <span>
            {deck.events.length.toLocaleString()} {deck.events.length === 1 ? 'slide' : 'slides'} ·{' '}
            {matchCount}
          </span>
          {dateFiltered && hasNextPage && !error && data.length >= fetchCap && listLink}
          {error && (
            <button
              type="button"
              className="font-medium text-primary hover:underline"
              onClick={() => refetch()}
            >
              Retry
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
