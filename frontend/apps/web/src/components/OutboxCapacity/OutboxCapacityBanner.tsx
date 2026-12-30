import { type OutboxCapacity, useOutboxQueue } from '@ci/common';
import { TriangleAlert } from '@ci/shadcn/icons';

type Level = 'full' | 'nearly-full' | null;

function levelOf(capacity: OutboxCapacity | null | undefined): Level {
  if (!capacity || capacity.used < capacity.warnAt) {
    return null;
  }

  return capacity.used >= capacity.max ? 'full' : 'nearly-full';
}

/** The sentence to show, worst first; null while there is plenty of room. */
function noticeFor(positions: OutboxCapacity | null, others: OutboxCapacity | null): string | null {
  const positionLevel = levelOf(positions);
  const otherLevel = levelOf(others);

  if (positionLevel === 'full') {
    return 'This phone is full of locations that haven’t uploaded, so new ones aren’t being saved. Keep the app open where it can reach your Memory.';
  }

  if (otherLevel === 'full') {
    return 'This phone is full of items that haven’t uploaded, so new ones can’t be saved. Keep the app open where it can reach your Memory.';
  }

  if (positionLevel && positions) {
    return `${positions.used.toLocaleString()} locations are waiting to upload, and this phone can hold ${positions.max.toLocaleString()}. Keep the app open where it can reach your Memory.`;
  }

  if (otherLevel && others) {
    return `${others.used.toLocaleString()} items are waiting to upload, and this phone can hold ${others.max.toLocaleString()}. Keep the app open where it can reach your Memory.`;
  }

  return null;
}

/**
 * One row above every page once the phone's upload queue is running out of room, or has run out
 * and is refusing new captures. Refused location fixes leave no other trace: the recorder runs
 * with the app closed and has nobody to tell. Nothing on web, which has no queue.
 */
export function OutboxCapacityBanner() {
  const { positionCapacity, capacity } = useOutboxQueue();
  const notice = noticeFor(positionCapacity, capacity);

  if (!notice) {
    return null;
  }

  return (
    <div
      data-testid="outbox-capacity-notice"
      className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-3 py-1.5 text-sm text-foreground"
    >
      <TriangleAlert className="h-4 w-4 shrink-0 text-destructive" strokeWidth={1.5} aria-hidden />
      <p role="status" className="min-w-0 flex-1">
        {notice}
      </p>
    </div>
  );
}
