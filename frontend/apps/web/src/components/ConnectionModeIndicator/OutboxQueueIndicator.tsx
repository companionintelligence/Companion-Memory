import { useOutboxQueue } from '@ci/common';
import { Badge } from '@ci/shadcn';
import { useTranslation } from 'react-i18next';

import { useWaitingUploads } from '@/lib/waitingUploads';

/**
 * Queue-depth chips sitting beside {@link ConnectionModeIndicator}, in the same minimal
 * style: a dot plus a number.
 *
 * Two separate chips, deliberately. `pending` is ambient — captures are safely on disk and
 * will drain on their own, so it reads as a neutral outline chip like the mode indicator.
 * `needs_attention` is not ambient: flushing has given up on those items and only the user
 * can resolve them, so it gets the destructive variant to be unmistakably distinct.
 *
 * Both include the photos, recordings and files from the Capture sheet, which wait in the page's
 * own storage because the outbox holds no files.
 *
 * Renders nothing when nothing waits — the chip is a signal, not permanent chrome.
 */
export function OutboxQueueIndicator() {
  const queue = useOutboxQueue();
  const uploads = useWaitingUploads();
  const pending = queue.pending + uploads.waiting;
  const needsAttention = queue.needsAttention + uploads.refused + uploads.unowned.length;
  const { t } = useTranslation();

  if (pending === 0 && needsAttention === 0) {
    return null;
  }

  return (
    <>
      {pending > 0 && (
        <Badge
          variant="outline"
          className="select-none gap-1.5"
          aria-label={t('OUTBOX_PENDING_COUNT', { n: pending })}
        >
          <span className="inline-block size-1.5 shrink-0 rounded-full bg-sky-500" aria-hidden="true" />
          <span aria-hidden="true">{pending}</span>
        </Badge>
      )}

      {needsAttention > 0 && (
        <Badge
          variant="destructive"
          className="select-none gap-1.5"
          aria-label={t('OUTBOX_NEEDS_ATTENTION_COUNT', { n: needsAttention })}
        >
          <span aria-hidden="true">{needsAttention}</span>
        </Badge>
      )}
    </>
  );
}
