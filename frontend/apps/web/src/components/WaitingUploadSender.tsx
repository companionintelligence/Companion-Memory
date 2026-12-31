import { useEffect } from 'react';

import { useConnectionMode } from '@ci/common';
import { useToast } from '@ci/shadcn';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/hooks';
import { rehydrateMemoryUploadQueue } from '@/lib/memoryUploadQueue';
import { countWaitingUploadsFor } from '@/lib/waitingUploads';

/**
 * Sends the captures that wait on this device (`lib/memoryUploadQueue.ts`): when the app starts,
 * when Memory can be reached again, after a sign-in, and when the app comes back into view.
 * Renders nothing; mount once, inside `AuthProvider`.
 */
export function WaitingUploadSender() {
  const { mode } = useConnectionMode();
  const [{ authenticated, authToken, signInEnded }] = useAuth();
  const { toast } = useToast();
  const { t } = useTranslation();
  const ready = mode === 'connected' && authenticated && !signInEnded;

  // The screens say what waits for this account, and what for another one.
  useEffect(() => {
    void countWaitingUploadsFor(authToken ?? null);
  }, [authenticated, authToken]);

  useEffect(() => {
    if (!ready) {
      return;
    }

    const send = () => {
      void rehydrateMemoryUploadQueue(authToken).then((sent) => {
        if (sent.length > 0) {
          toast.success(t('CAPTURE_WAITING_SENT', { n: sent.length }));
        }
      });
    };

    const sendWhenShown = () => {
      if (document.visibilityState === 'visible') {
        send();
      }
    };

    send();
    document.addEventListener('visibilitychange', sendWhenShown);

    return () => document.removeEventListener('visibilitychange', sendWhenShown);
  }, [ready, authToken, t, toast]);

  return null;
}
