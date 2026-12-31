import { useState } from 'react';

import { Button } from '@ci/shadcn';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/hooks';
import { rehydrateMemoryUploadQueue, saveEarlierUpload } from '@/lib/memoryUploadQueue';
import {
  deleteRefusedUploads,
  forgetEarlierUpload,
  retryRefusedUploads,
  useWaitingUploads,
} from '@/lib/waitingUploads';

/**
 * One capture that an earlier version kept without noting whose it is. The person who is signed in
 * says whether it goes to their Memory: it can be somebody else's who used this device.
 */
function UnownedCapture({ id, createdAt }: { id: string; createdAt: string }) {
  const { t } = useTranslation();
  const [{ authToken }] = useAuth();
  const [deleting, setDeleting] = useState(false);
  const [failed, setFailed] = useState(false);
  const date = new Date(createdAt).toLocaleString();

  const save = () => {
    setFailed(false);
    saveEarlierUpload(id, authToken).catch(() => setFailed(true));
  };

  return (
    <li className="pt-2">
      <p>
        {deleting
          ? t('CAPTURE_UNOWNED_DELETE_QUESTION', { date })
          : t(failed ? 'CAPTURE_UNOWNED_FAILED' : 'CAPTURE_UNOWNED_DATE', { date })}
      </p>
      <div className="flex justify-center gap-2 pt-2">
        <Button size="sm" variant="secondary" onClick={deleting ? () => setDeleting(false) : save}>
          {t(deleting ? 'CAPTURE_KEEP' : 'CAPTURE_UNOWNED_SAVE')}
        </Button>
        <Button
          size="sm"
          variant="destructive"
          onClick={() => (deleting ? void forgetEarlierUpload(id) : setDeleting(true))}
        >
          {t(deleting ? 'CAPTURE_DELETE_FOR_GOOD' : 'CAPTURE_DELETE')}
        </Button>
      </div>
    </li>
  );
}

/**
 * The captures on this device that Memory does not have: the ones that go out by themselves, the
 * ones Memory turned down, which only the person can send again or delete, and the ones nobody
 * knows the owner of. Nothing when there are none.
 */
export function WaitingCaptures() {
  const { t } = useTranslation();
  const [{ authToken }] = useAuth();
  const { waiting, refused, reason, others, unowned } = useWaitingUploads();
  const [deleting, setDeleting] = useState(false);

  const tryAgain = async () => {
    await retryRefusedUploads();
    await rehydrateMemoryUploadQueue(authToken);
  };

  const deleteThem = async () => {
    setDeleting(false);
    await deleteRefusedUploads();
  };

  return (
    <div role="status" className="text-center text-xs text-zinc-300">
      {waiting > 0 && <p className="pt-3">{t('CAPTURE_WAITING_COUNT', { n: waiting })}</p>}

      {others > 0 && <p className="pt-3">{t('CAPTURE_WAITING_OTHERS', { n: others })}</p>}

      {refused > 0 && (
        <>
          <p className="pt-3">
            {deleting ? t('CAPTURE_DELETE_QUESTION') : t('CAPTURE_REFUSED_COUNT', { n: refused, reason })}
          </p>
          <div className="flex justify-center gap-2 pt-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => (deleting ? setDeleting(false) : void tryAgain())}
            >
              {t(deleting ? 'CAPTURE_KEEP' : 'CAPTURE_TRY_AGAIN')}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => (deleting ? void deleteThem() : setDeleting(true))}
            >
              {t(deleting ? 'CAPTURE_DELETE_FOR_GOOD' : 'CAPTURE_DELETE')}
            </Button>
          </div>
        </>
      )}

      {unowned.length > 0 && (
        <>
          <p className="pt-3">{t('CAPTURE_UNOWNED_COUNT', { n: unowned.length })}</p>
          <ul>
            {unowned.map(({ id, createdAt }) => (
              <UnownedCapture key={id} id={id} createdAt={createdAt} />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
