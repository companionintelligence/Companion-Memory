import { useCallback, useEffect, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react';

import { fetchJson, FetchJsonError, isNativePlatform, isTauriPlatform, openLinkOutsideApp } from '@ci/common';
import { Badge, Button, Label, RadioGroup } from '@ci/shadcn';
import { Link } from 'react-router-dom';

import { useAuth } from '@/hooks';

import {
  SettingsFooter,
  SettingsForm,
  SettingsGroup,
  SettingsLoading,
  SettingsNotice,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
} from '../kit';

/** `GET /api/portal-registration`. */
export interface CompanionRegistrationStatus {
  available: boolean;
  unavailableReason: 'hub_managed' | 'portal_disabled' | null;
  portalUrl: string;
  allowedUrls: string[];
  companionAccountConnected: boolean;
  companionSignInAvailable: boolean;
  registrations: CompanionRegistration[];
}

export interface CompanionRegistration {
  deviceId: string;
  resource: string;
  url: string;
  scope: 'network' | 'this-computer';
  portalUrl: string;
  createdAt: string;
  /**
   * False when the Portal holds fewer sign-in signatures for this Memory than it now accepts, so the
   * Portal still signs its tokens the older way. Adding it again fixes that. Absent from an older server.
   */
  tokenAlgsCurrent?: boolean;
  /**
   * True once the Portal signs this Memory's tokens with the post-quantum signature only, and the older
   * one is refused. Absent from an older server.
   */
  postQuantumOnly?: boolean;
}

/** What a registration that takes only post-quantum sign-ins says under its address. */
export const POST_QUANTUM_ONLY_HINT =
  'Takes only post-quantum sign-ins. If your apps stop signing in here, remove it and add it again.';

/** What a registration that needs adding again says under its address. */
export const ADD_AGAIN_HINT =
  'Add it again so your Companion account signs your apps in here with the newer, post-quantum signature.';

type Outcome = { tone: 'success' | 'error' | 'muted'; text: string };

/** What the Portal round trip came back with (`GET /api/portal-registration/callback`). */
const RETURN_MESSAGES: Record<string, Outcome> = {
  added: { tone: 'success', text: 'Added to your Companion account. Your apps can now find this Memory.' },
  cancelled: { tone: 'muted', text: 'Nothing was added.' },
  expired: {
    tone: 'error',
    text: 'That took more than 10 minutes, or the link was already used. Add this Memory again.',
  },
  failed: { tone: 'error', text: 'Your Companion account did not add this Memory. Try again.' },
};

/** The apps open the Portal page in the system browser, and come back to this one. */
const finishesElsewhere = () => isNativePlatform() || isTauriPlatform();

/**
 * Where the status is read from, naming this page's own address so the server can offer it. Not
 * from the phone app: its pages come from the app, and its requests carry no `Origin`.
 */
function statusPath(): string {
  return isNativePlatform()
    ? '/api/portal-registration'
    : `/api/portal-registration?origin=${encodeURIComponent(window.location.origin)}`;
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof FetchJsonError ? error.message : fallback;
}

/** A link to the Portal, which the desktop and phone apps hand to the system browser. */
function PortalLink({ href, children }: { href: string; children: ReactNode }) {
  const openOutside = (event: MouseEvent) => {
    if (finishesElsewhere()) {
      event.preventDefault();
      void openLinkOutsideApp(href).catch(() => undefined);
    }
  };

  return (
    <a
      className="underline underline-offset-2"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={openOutside}
    >
      {children}
    </a>
  );
}

/** Which of the addresses the server offers to add. */
function AddressChoice({
  addresses,
  value,
  onChange,
}: {
  addresses: string[];
  value: string;
  onChange: (address: string) => void;
}) {
  return (
    <RadioGroup value={value} onValueChange={onChange} className="space-y-2" aria-label="Address">
      {addresses.map((option, index) => (
        <div key={option} className="flex items-start gap-3">
          <RadioGroup.Item
            id={`registrationAddress-${index}`}
            value={option}
            aria-describedby={`registrationAddress-${index}-description`}
          />
          <div className="grid min-w-0 gap-0.5 text-sm leading-none">
            <Label htmlFor={`registrationAddress-${index}`} className="cursor-pointer break-all">
              {option}
            </Label>
            <span id={`registrationAddress-${index}-description`} className="text-muted-foreground text-xs">
              {option === window.location.origin ? 'The address you are using now' : 'From APP_BASE_URL'}
            </span>
          </div>
        </div>
      ))}
    </RadioGroup>
  );
}

/**
 * Settings > Companion account: add a Memory that no Hub installed to the owner's Companion
 * account, so their apps find it without a typed address. The Portal asks them to confirm, then
 * sends the browser back through `/api/portal-registration/callback` to this page.
 */
export function CompanionRegistrationSection() {
  const [{ authToken }] = useAuth();
  const [status, setStatus] = useState<CompanionRegistrationStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chosenAddress, setChosenAddress] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [removed, setRemoved] = useState<CompanionRegistration | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await fetchJson<CompanionRegistrationStatus>(statusPath(), {
        headers: { ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
      });

      setStatus(result ?? null);
      setLoadError(null);
    } catch (error) {
      setLoadError(messageOf(error, 'Could not load your Companion account settings.'));
    }
  }, [authToken]);

  useEffect(() => {
    void load();
  }, [load]);

  // Coming back from the system browser, where the desktop and phone apps finish.
  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState === 'visible') {
        void load();
      }
    };

    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);

    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [load]);

  // The browser's Back from the Portal page restores this one as it was left, mid-add.
  useEffect(() => {
    const onRestore = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setBusy(false);
        void load();
      }
    };

    window.addEventListener('pageshow', onRestore);

    return () => window.removeEventListener('pageshow', onRestore);
  }, [load]);

  // The callback returns here with `?registration=<result>`. Read it once, then drop it from the
  // address, so a reload does not say it again.
  useEffect(() => {
    const url = new URL(window.location.href);
    const result = url.searchParams.get('registration');

    if (result == null) {
      return;
    }

    setOutcome(RETURN_MESSAGES[result] ?? RETURN_MESSAGES.failed);
    url.searchParams.delete('registration');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  }, []);

  // Only what the server will take: the address this page is at, then `APP_BASE_URL`.
  const addresses = status?.allowedUrls ?? [];
  const address = chosenAddress && addresses.includes(chosenAddress) ? chosenAddress : addresses[0];

  const add = (event: FormEvent) => {
    event.preventDefault();

    if (address) {
      void startAdding(address);
    }
  };

  /** Off to the Portal to add `url`, or to add it again: the server takes only `addresses`. */
  const startAdding = async (url: string) => {
    setBusy(true);
    setOutcome(null);
    setRemoved(null);

    try {
      const result = await fetchJson<{ redirectUrl: string }>('/api/portal-registration/start', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({ url }),
      });

      if (!result?.redirectUrl) {
        throw new Error('No page to go to');
      }

      // In a browser this leaves the page; the desktop and phone apps open the system browser.
      await openLinkOutsideApp(result.redirectUrl);

      if (finishesElsewhere()) {
        setOutcome({ tone: 'muted', text: 'Finish adding it in your browser, then come back here.' });
        setBusy(false);
      }
    } catch (error) {
      setOutcome({ tone: 'error', text: messageOf(error, 'Could not open your Companion account.') });
      setBusy(false);
    }
  };

  const remove = async (registration: CompanionRegistration) => {
    setBusy(true);
    setOutcome(null);
    setRemoved(null);

    try {
      await fetchJson(`/api/portal-registration?device_id=${encodeURIComponent(registration.deviceId)}`, {
        method: 'DELETE',
        headers: { ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
      });
      setRemoved(registration);
      await load();
    } catch (error) {
      setOutcome({ tone: 'error', text: messageOf(error, 'Could not remove it. Try again.') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      title="Companion account"
      description="Add this Memory to your Companion account, so the browser extension, Companion Capture and the phone app find it without a typed address."
      help="For a Memory you run yourself, not one a Companion Hub installed. Only you see it. Your apps never pick it on their own: you choose it, and they show you its address."
    >
      {removed ? (
        <SettingsNotice tone="info" role="status">
          Removed {removed.url} from this Memory. Remove it from your Companion account too, so your apps stop
          listing it: <PortalLink href={removed.portalUrl}>{removed.portalUrl}</PortalLink>. Apps that already
          signed in keep their keys until you delete them under API keys.
        </SettingsNotice>
      ) : null}

      {loadError ? <SettingsStatus tone="error">{loadError}</SettingsStatus> : null}

      {status == null ? (
        loadError ? null : (
          <SettingsGroup>
            <SettingsLoading />
          </SettingsGroup>
        )
      ) : (
        <>
          {status.unavailableReason === 'hub_managed' ? (
            <SettingsNotice>
              This Memory came with your Companion Hub, which already lists it in your Companion account.
              There is nothing to add.
            </SettingsNotice>
          ) : status.unavailableReason === 'portal_disabled' ? (
            <SettingsNotice tone="warning">
              Companion sign-in is turned off on this Memory (PORTAL_OIDC_ENABLED=false), so it cannot be
              added.
            </SettingsNotice>
          ) : null}

          {/* The apps sign in with a Companion account, so this account needs it connected too. */}
          {!status.available || status.companionAccountConnected ? null : status.companionSignInAvailable ? (
            <SettingsNotice>
              Your apps sign in with your Companion account. After adding this Memory, connect that same
              Companion account to your account here, under{' '}
              <Link to="/self" className="underline underline-offset-2">
                Account
              </Link>
              .
            </SettingsNotice>
          ) : (
            <SettingsNotice tone="warning">
              Companion sign-in is not set up on this Memory (OIDC_ISSUER_URL), so your apps cannot sign in to
              it until it is.
            </SettingsNotice>
          )}

          {status.available && address ? (
            <SettingsGroup title="This Memory">
              <SettingsForm onSubmit={add}>
                <SettingsRow
                  label="Address"
                  hint="Where your apps will reach this Memory. To add it at another address, open this page there."
                >
                  {addresses.length > 1 ? (
                    <AddressChoice addresses={addresses} value={address} onChange={setChosenAddress} />
                  ) : (
                    <p className="text-sm break-all">{address}</p>
                  )}
                </SettingsRow>
                <SettingsFooter
                  status={
                    outcome ? <SettingsStatus tone={outcome.tone}>{outcome.text}</SettingsStatus> : null
                  }
                >
                  <Button type="submit" disabled={busy}>
                    Add to my Companion account
                  </Button>
                </SettingsFooter>
              </SettingsForm>
            </SettingsGroup>
          ) : (
            <>
              {status.available ? (
                <SettingsNotice tone="warning">
                  {isNativePlatform()
                    ? 'To add this Memory, open this page in a browser at its https:// address, or set APP_BASE_URL to that address.'
                    : 'The address you are using cannot be added. Open this page at the https:// address of this Memory (or at http://localhost on its own computer), or set APP_BASE_URL to it.'}
                </SettingsNotice>
              ) : null}
              {outcome ? <SettingsStatus tone={outcome.tone}>{outcome.text}</SettingsStatus> : null}
            </>
          )}

          {status.registrations.length > 0 ? (
            <SettingsGroup
              title="Added"
              description="Removing one stops this Memory accepting sign-ins addressed to it."
            >
              {status.registrations.map((registration) => (
                <SettingsRow
                  key={registration.deviceId}
                  label={<span className="break-all">{registration.url}</span>}
                  meta={
                    registration.scope === 'this-computer' ? (
                      <Badge variant="secondary">This computer</Badge>
                    ) : null
                  }
                  hint={
                    registration.postQuantumOnly
                      ? `Added ${new Date(registration.createdAt).toLocaleDateString()}. ${POST_QUANTUM_ONLY_HINT}`
                      : registration.tokenAlgsCurrent === false
                        ? `Added ${new Date(registration.createdAt).toLocaleDateString()}. ${
                            addresses.includes(registration.url)
                              ? ADD_AGAIN_HINT
                              : `${ADD_AGAIN_HINT} Open this page at ${registration.url} to do it.`
                          }`
                        : `Added ${new Date(registration.createdAt).toLocaleDateString()}`
                  }
                  control={
                    <div className="flex gap-2">
                      {registration.tokenAlgsCurrent === false && addresses.includes(registration.url) ? (
                        <Button
                          type="button"
                          size="sm"
                          disabled={busy}
                          onClick={() => void startAdding(registration.url)}
                          aria-label={`Add ${registration.url} again`}
                        >
                          Add again
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => void remove(registration)}
                        aria-label={`Remove ${registration.url}`}
                      >
                        Remove
                      </Button>
                    </div>
                  }
                />
              ))}
            </SettingsGroup>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}
