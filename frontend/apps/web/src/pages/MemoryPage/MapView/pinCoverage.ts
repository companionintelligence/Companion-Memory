interface PinResult {
  shown: number;
  totalCount: number;
  truncated: boolean;
  loading: boolean;
  error: boolean;
  /** Only the shared map pages the feed. Its next page may contain the first located result. */
  moreSharedResults: boolean;
}

/** Count pins in the loaded set, independently of viewport, clusters and the explorer's page. */
export function pinCoverage({ shown, totalCount, truncated, loading, error, moreSharedResults }: PinResult) {
  const partial = truncated || shown < totalCount;
  const count = shown.toLocaleString();
  const loaded = partial
    ? `${count} of ${totalCount.toLocaleString()} pins loaded`
    : shown === 1
      ? '1 pin loaded'
      : `${count} pins loaded`;
  const waiting = loading && shown === 0;
  const failed = error && shown === 0;
  const empty = shown === 0 && !loading && !error && !partial && !moreSharedResults;
  let notice: string | null = null;

  if (!waiting && !failed && !empty && !moreSharedResults) {
    if (loading) {
      notice = `${loaded} · Refreshing…`;
    } else if (error) {
      notice = `${loaded} · Couldn’t update pins`;
    } else if (partial) {
      notice = `${loaded}. Narrow the dates or search this area.`;
    } else {
      notice = loaded;
    }
  }

  return { loading: waiting, error: failed, empty, notice };
}
