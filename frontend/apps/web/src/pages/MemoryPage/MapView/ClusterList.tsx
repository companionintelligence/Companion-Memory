import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { Button } from '@ci/shadcn';

// A single address can have every event in the response. Keep the scroll area
// compact and mount only one page of event buttons and chat contexts at a time.
const PAGE_SIZE = 30;

export function ClusterList<T>({ items, renderItem }: { items: T[]; renderItem: (item: T) => ReactNode }) {
  const [page, setPage] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const focusAfterPaging = useRef(false);
  const lastPage = Math.max(0, Math.ceil(items.length / PAGE_SIZE) - 1);
  const current = Math.min(page, lastPage);
  const start = current * PAGE_SIZE;
  const end = Math.min(items.length, start + PAGE_SIZE);

  // A keyboard user should be able to read the new page from its start.
  // On the last page the Next button becomes disabled and loses focus.
  useLayoutEffect(() => {
    if (focusAfterPaging.current) {
      focusAfterPaging.current = false;
      list.current?.focus({ preventScroll: true });
    }
  }, [current]);

  const range = `${(start + 1).toLocaleString()}–${end.toLocaleString()} of ${items.length.toLocaleString()}`;

  function goToPage(next: number, keyboard: boolean) {
    focusAfterPaging.current = keyboard;
    setPage(next);
  }

  return (
    <>
      <div
        ref={list}
        key={current}
        role="group"
        aria-label={`Pins ${range}`}
        tabIndex={-1}
        className="max-h-[clamp(4rem,100cqh-7rem,18rem)] overflow-y-auto py-2"
      >
        {items.slice(start, end).map(renderItem)}
      </div>
      {lastPage > 0 && (
        <div className="flex items-center justify-between gap-1 border-t border-border px-1 py-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Previous pins"
            disabled={current === 0}
            onClick={(event) => goToPage(current - 1, event.detail === 0)}
          >
            Previous
          </Button>
          <span role="status" className="text-xs tabular-nums">
            {range}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Next pins"
            disabled={current === lastPage}
            onClick={(event) => goToPage(current + 1, event.detail === 0)}
          >
            Next
          </Button>
        </div>
      )}
    </>
  );
}
