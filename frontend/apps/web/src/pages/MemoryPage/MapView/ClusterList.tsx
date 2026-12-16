import { useState, type ReactNode } from 'react';

import { Button } from '@ci/shadcn';

// A single address can have every event in the response. Keep the scroll area
// compact and mount only one page of event buttons and chat contexts at a time.
const PAGE_SIZE = 30;

export function ClusterList<T>({ items, renderItem }: { items: T[]; renderItem: (item: T) => ReactNode }) {
  const [page, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(items.length / PAGE_SIZE) - 1);
  const current = Math.min(page, lastPage);
  const start = current * PAGE_SIZE;
  const end = Math.min(items.length, start + PAGE_SIZE);

  return (
    <>
      <div key={current} className="max-h-[clamp(4rem,100cqh-7rem,18rem)] overflow-y-auto py-2">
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
            onClick={() => setPage(current - 1)}
          >
            Previous
          </Button>
          <span role="status" className="text-xs tabular-nums">
            {(start + 1).toLocaleString()}–{end.toLocaleString()} of {items.length.toLocaleString()}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Next pins"
            disabled={current === lastPage}
            onClick={() => setPage(current + 1)}
          >
            Next
          </Button>
        </div>
      )}
    </>
  );
}
