import { useState } from 'react';

import { AlertDialog, LoadingButton } from '@ci/shadcn';

import { useAuth } from '@/hooks';

/**
 * The question a phone sign-out asks when captures it could not upload are still queued:
 * signing out deletes them. Nothing is signed out or deleted until "Sign out"; "Cancel"
 * keeps the session and the queue as they are. The copy promises only that: a capture
 * waiting for the connection uploads once it is back, but one the Memory refused stays in
 * "needs attention" until someone retries it.
 *
 * Mounted once, inside `AuthProvider`, because `useAuth`'s logout raises the question for
 * every way out (Log out in the Self menu, Log out on the phone's Settings page), and the
 * button that started it may be gone by the time the last upload try ends.
 */
export function UnsentCapturesSignOutDialog() {
  const [{ signOutPrompt }, { confirmSignOut, cancelSignOut }] = useAuth();
  const { open, unsentCaptures, notificationError } = signOutPrompt;
  const one = unsentCaptures === 1;
  // Signing out revokes the key and drops the offline copy, which can take a few seconds. The
  // question stays up until it is done, rather than closing with nothing on screen to show for it.
  const [signingOut, setSigningOut] = useState(false);

  const signOut = async () => {
    setSigningOut(true);

    try {
      await confirmSignOut();
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <AlertDialog
      open={open || signingOut}
      onOpenChange={(next) => {
        if (!next && !signingOut) {
          cancelSignOut();
        }
      }}
    >
      <AlertDialog.Content>
        <AlertDialog.Header>
          <AlertDialog.Title>
            {notificationError
              ? 'Phone reminders need attention'
              : one
                ? "1 capture hasn't uploaded yet"
                : `${unsentCaptures} captures haven't uploaded yet`}
          </AlertDialog.Title>
          <AlertDialog.Description>
            {notificationError ??
              (one
                ? 'Sign out and delete it? To keep it, cancel and stay signed in.'
                : 'Sign out and delete them? To keep them, cancel and stay signed in.')}
          </AlertDialog.Description>
        </AlertDialog.Header>
        <AlertDialog.Footer>
          <AlertDialog.Cancel disabled={signingOut}>Cancel</AlertDialog.Cancel>
          <LoadingButton variant="destructive" loading={signingOut} onClick={() => void signOut()}>
            {signingOut ? 'Signing out…' : notificationError ? 'Retry sign out' : 'Sign out'}
          </LoadingButton>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog>
  );
}
