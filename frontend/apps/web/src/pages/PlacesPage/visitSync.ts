import { headings, type VisitHeading } from './visitImport';

// A timestamp cursor is a pagination aid, not a change cursor. Re-read the
// loaded window so a late revision or a withdrawal cannot disappear behind it.
export async function visitWindow(read: (path: string) => Promise<unknown>, count: number) {
  const visits: VisitHeading[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let nextCursor: string | null = null;
  const pages = Math.max(1, Math.ceil(count / 50));
  for (let n = 0; n < pages; n++) {
    const path: string =
      'visits?summary=1&limit=50' + (nextCursor ? '&cursor=' + encodeURIComponent(nextCursor) : '');
    const page: ReturnType<typeof headings> = headings(await read(path), true);
    for (const item of page.visits) {
      if (seen.has(item.visitId)) {
        throw new Error('Changed page');
      }

      seen.add(item.visitId);
      visits.push(item);
    }

    nextCursor = page.nextCursor;
    if (nextCursor === null) {
      break;
    }

    if (!nextCursor || cursors.has(nextCursor) || !page.visits.length) {
      throw new Error('Invalid cursor');
    }

    cursors.add(nextCursor);
  }

  return { visits, nextCursor };
}

// Keep an approved write in the originating account view. Never store a
// readable copy of room evidence in browser storage or retry with a new login.
export function scheduleVisits(run: () => Promise<void>, period: number) {
  let running = false;
  let closed = false;
  let timer: number | undefined;
  const next = () => {
    timer = window.setTimeout(tick, period);
  };

  async function tick() {
    if (closed || running) {
      return;
    }

    window.clearTimeout(timer);
    if (document.hidden) {
      next();

      return;
    }

    running = true;
    try {
      await run();
    } finally {
      running = false;
      if (!closed) {
        next();
      }
    }
  }

  const wake = () => void tick();
  window.addEventListener('online', wake);
  window.addEventListener('focus', wake);
  window.addEventListener('pageshow', wake);
  document.addEventListener('visibilitychange', wake);
  next();

  return () => {
    closed = true;
    window.clearTimeout(timer);
    window.removeEventListener('online', wake);
    window.removeEventListener('focus', wake);
    window.removeEventListener('pageshow', wake);
    document.removeEventListener('visibilitychange', wake);
  };
}
