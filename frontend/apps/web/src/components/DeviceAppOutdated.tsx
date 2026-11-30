import { useState } from 'react';

import { isNativePlatform, refreshDeviceAccessToken, type DeviceAppOutdated as Outdated } from '@ci/common';
import { Button, Card, LoadingButton } from '@ci/shadcn';

import { useAuth } from '@/hooks';

export const DEVICE_APP_OUTDATED_COPY: Record<Outdated, { title: string; body: string }> = {
  memory: {
    title: 'Memory Server needs an update',
    body:
      'This app signs in with short-lived passes. The Memory Server it is connected to is too old to give ' +
      'them out. Update it (on a Hub, update the Companion Memory app), then check again. You are still ' +
      'signed in and anything waiting to upload is kept.',
  },
  app: {
    title: 'Update this app',
    body:
      'This version of the app is older than the Memory Server it is connected to and cannot sign in to it ' +
      'safely. Update the app to keep using it. You are still signed in and anything waiting to upload is kept.',
  },
};

/**
 * Shown in place of every signed-in page while the native side answers `legacy`
 * (`deviceAppOutdated` in @ci/common): Memory, or this app's own shell, is too old to trade the
 * device key for short-lived tokens.
 *
 * The page used to be handed the key itself then, a credential that works from anywhere until it
 * is revoked, in reach of any script that ran in the page. Now it has nothing to send, so rather
 * than let every page fail on its own terms (or send a signed-in person to sign in again, which
 * would mint a key the same Memory cannot trade either), it says what to update. Nothing is signed
 * out and the queue is untouched unless the person asks.
 *
 * Signing out is always on offer. The person may not be able to update that Memory at all (it is
 * someone else's Hub), and a phone that could only check again stayed on this card for good, even
 * across restarts. Sign-out asks first when captures have not uploaded.
 */
export function DeviceAppOutdated({ outdated }: { outdated: Outdated }) {
  const [, { logout }] = useAuth();
  const [checking, setChecking] = useState(false);
  // Sign-out first gives queued captures a last chance to upload and asks Memory to revoke the key,
  // which takes a few seconds. The card stays up meanwhile, so the button says it is working.
  const [signingOut, setSigningOut] = useState(false);
  const copy = DEVICE_APP_OUTDATED_COPY[outdated];

  const signOut = () => {
    setSigningOut(true);
    // Settles without signing out when it asks about unsent captures first: the button comes back.
    void logout().finally(() => setSigningOut(false));
  };

  const checkAgain = () => {
    setChecking(true);
    void refreshDeviceAccessToken(null).finally(() => setChecking(false));
  };

  return (
    <div
      className="flex h-lvh w-full items-center justify-center p-6 md:p-10"
      data-testid="device-app-outdated"
    >
      <Card className="w-full max-w-md rounded-2xl border">
        <Card.Header>
          <Card.Title className="text-center">{copy.title}</Card.Title>
        </Card.Header>
        <Card.Content className="space-y-4 text-center">
          <p className="text-muted-foreground">{copy.body}</p>
          <div className="flex flex-col items-center gap-2">
            {outdated === 'memory' && (
              <Button variant="outline" onClick={checkAgain} disabled={checking || signingOut}>
                {checking ? 'Checking…' : 'Check again'}
              </Button>
            )}
            {/* The desktop app has its own Memory, so there is no other one to pick there. */}
            <LoadingButton
              variant="ghost"
              onClick={signOut}
              loading={signingOut}
              disabled={checking}
              data-testid="device-app-outdated-sign-out"
            >
              {signingOut ? 'Signing out…' : isNativePlatform() ? 'Use another Memory Server' : 'Sign out'}
            </LoadingButton>
          </div>
        </Card.Content>
      </Card>
    </div>
  );
}
