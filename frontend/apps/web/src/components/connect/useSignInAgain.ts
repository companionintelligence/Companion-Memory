import { useState } from 'react';

import { apiKeyHeaders, buildApiUrl } from '@ci/common';
import { useToast } from '@ci/shadcn';

import { useAuth } from '@/hooks';

/**
 * Sends the person to a service's sign-in page for a connection they already have. The page they
 * return to stores the new sign-in on that connection, so what it synced stays.
 */
export function useSignInAgain() {
  // `authToken` is null in the phone app, which signs its requests with a device key instead.
  const [{ authToken }] = useAuth();
  const { toast } = useToast();
  const [opening, setOpening] = useState(false);

  async function signInAgain(rawConnectionId: string) {
    setOpening(true);

    try {
      const response = await fetch(buildApiUrl(`/api/connections/${rawConnectionId}/connect`), {
        method: 'GET',
        headers: {
          ...apiKeyHeaders(),
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
      });

      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.message || 'Could not open the sign-in page. Please try again.');
      }

      const { url } = await response.json();
      window.location.href = url;
    } catch (err) {
      console.error('Error opening the sign-in page:', err);
      toast.error(err instanceof Error ? err.message : 'Could not open the sign-in page. Please try again.');
      setOpening(false);
    }
  }

  return { signInAgain, opening };
}
