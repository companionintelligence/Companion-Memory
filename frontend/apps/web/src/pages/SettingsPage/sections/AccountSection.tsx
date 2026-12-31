import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';

import { fetchJson, FetchJsonError } from '@ci/common';
import { Button, Dialog, EmailInput, Input, Label, PasswordInput } from '@ci/shadcn';
import { TriangleAlert } from '@ci/shadcn/icons';

import { useNeedsWebSignIn, WebSignInRequired } from '@/components/WebSignInRequired';
import { useAuth, useCurrentUser } from '@/hooks';

import {
  SettingsFooter,
  SettingsForm,
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
} from '../kit';

import { messageFrom } from './accountMessages';
import { CompanionAccountGroup } from './CompanionAccountGroup';
import { RecoveryCodesSection } from './RecoveryCodesSection';

/**
 * What "sign in again" means for someone the Hub signs in: the bridge only mints a
 * fresh session when there is no Memory session to keep, so reloading alone would
 * keep the old one.
 */
/**
 * What to do when the server wants a fresh sign-in for a change (`REAUTH_REQUIRED`): an account with
 * no password of its own proves itself by a sign-in less than 10 minutes old
 * (`AccountController.REAUTH_SESSION_WINDOW_MS`). Both say to log out first, since refreshing the
 * page keeps the same session, and name the time limit, so the message does not read as an error.
 */
const SIGN_IN_AGAIN = 'Log out and back in, then come back here within 10 minutes to make this change.';
const HUB_SIGN_IN_AGAIN =
  'Log out, open Memory from your Hub again, then come back here within 10 minutes to make this change.';

/**
 * What a 403 from `DELETE /account` means. Only the device key a phone holds can meet
 * one: the route requires a key at `full` (`AccountController.remove`), and a phone
 * that signed in before keys were minted at `full` (#2661) still holds a `write` one.
 * Signing in again mints a new key at `full`. A web session is never refused this way;
 * the capability rule reads only API keys.
 */
const DEVICE_SIGN_IN_AGAIN_TO_DELETE =
  'This device needs a fresh sign-in to delete the account. Sign out, sign back in, then try again.';

/**
 * The `message` of a 409 from `DELETE /account` (`AccountController`): the caller is the last
 * administrator and other people still have accounts, so somebody has to take over first.
 */
const SUCCESSOR_REQUIRED = 'SUCCESSOR_REQUIRED';
const SUCCESSOR_NOT_FOUND = 'SUCCESSOR_NOT_FOUND';

/** The shortest new password the server accepts (`passwordPolicy.ts`). */
const MIN_PASSWORD_LENGTH = 8;

/**
 * An `onChange` that stores the field's value and drops its form's error, which was about the
 * values it was shown for. The browser's own checks (an address it won't accept, a too-short
 * password) stop the next submit before the form's handler runs. Without this, "New passwords do
 * not match." stayed beside a message about something else.
 */
function editAndClearError(set: (value: string) => void, setError: (error: null) => void) {
  return (e: ChangeEvent<HTMLInputElement>) => {
    set(e.target.value);
    setError(null);
  };
}

/**
 * Account settings — currently just deletion, which exists because both stores
 * require it: an app offering in-app signup must offer in-app account deletion
 * (Apple Guideline 5.1.1(v), Google Play Data Deletion). Self-hosting is not an
 * exemption; the initiation path has to live in the app even though the data sits on
 * the user's own appliance.
 *
 * The copy below states 30 days because that is `accountDeletion.graceDays` on the
 * server, which stamps `purge_after` at request time. If that default changes, this
 * text has to change with it — it is a promise made to the person clicking the
 * button, and the store disclosures repeat it. See
 * `docs/architecture/account-deletion.md`.
 */
const PURGE_GRACE_DESCRIPTION = '30 days';
export function AccountSection() {
  const [{ authToken }, { logout }] = useAuth();
  const { user, refetch: refetchUser } = useCurrentUser();
  // The native shell holds only a device key. Reading the account and changing its email or password
  // take a session JWT (`JwtAuthGuard`) — never a key — so there they can only answer "Unauthorized",
  // after the person has typed their current password. `DELETE /account` is the one route that takes
  // a key (at `full`), and it stays below.
  const needsWebSignIn = useNeedsWebSignIn();

  const [open, setOpen] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once the server says this is the last administrator: the dialog then asks who takes over.
  const [needsSuccessor, setNeedsSuccessor] = useState(false);
  const [successorEmail, setSuccessorEmail] = useState('');

  // Every way out of the dialog (Cancel, Escape, the close button, a click outside) clears what was
  // typed. Cancel used to only hide it, so reopening showed the email still filled in and the
  // destructive button already live.
  const closeDeleteDialog = () => {
    setOpen(false);
    setConfirmEmail('');
    setError(null);
    setNeedsSuccessor(false);
    setSuccessorEmail('');
  };

  const email = user?.email ?? '';
  // Mirrors the server's comparison so the button is only live when the request would
  // actually be accepted — the user should never meet the 400.
  const matches =
    email.length > 0 &&
    confirmEmail.trim().toLowerCase() === email.trim().toLowerCase() &&
    (!needsSuccessor || successorEmail.trim().length > 0);

  // Accounts provisioned by Portal/OIDC sign-in or by the Hub forward-auth bridge
  // were given a random 32-byte password the user has never seen — asking for a
  // "current password" to change email/password would lock them out permanently,
  // the same reason account deletion above doesn't require one either. The server
  // decides on exactly this flag (`AccountController.requireReauth`), whatever the
  // sign-in method; until it answers, assume the common case and ask.
  const [hasOwnPassword, setHasOwnPassword] = useState(true);
  const asksCurrentPassword = hasOwnPassword;
  // The Hub signs this session in by this address, so changing it here would strand
  // the account (`AccountController.changeEmail`). It also means "sign in again"
  // goes through the Hub.
  const [emailManagedByHub, setEmailManagedByHub] = useState(false);
  // The Companion (Portal) sign-in connected to this account, and whether this Memory offers one.
  const [companionAccount, setCompanionAccount] = useState<{ email: string | null } | null>(null);
  const [companionAvailable, setCompanionAvailable] = useState(false);
  const [accountVersion, setAccountVersion] = useState(0);
  const signInAgain = emailManagedByHub ? HUB_SIGN_IN_AGAIN : SIGN_IN_AGAIN;

  useEffect(() => {
    if (needsWebSignIn) {
      return;
    }

    fetchJson<{
      email: string;
      hasOwnPassword: boolean;
      emailManagedByHub: boolean;
      companionAccount?: { email: string | null } | null;
      companionAvailable?: boolean;
    }>('/api/account', {
      headers: { ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
    })
      .then((result) => {
        setHasOwnPassword(result?.hasOwnPassword ?? true);
        setEmailManagedByHub(result?.emailManagedByHub ?? false);
        setCompanionAccount(result?.companionAccount ?? null);
        setCompanionAvailable(result?.companionAvailable ?? false);
      })
      .catch(() => {});
  }, [authToken, needsWebSignIn, accountVersion]);

  const [newEmail, setNewEmail] = useState('');
  const [emailCurrentPassword, setEmailCurrentPassword] = useState('');
  const [emailSaving, setEmailSaving] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [emailSavedNote, setEmailSavedNote] = useState<string | null>(null);

  const handleChangeEmail = async (e: FormEvent) => {
    e.preventDefault();
    setEmailSaving(true);
    setEmailError(null);
    setEmailSavedNote(null);

    try {
      await fetchJson('/api/account/email', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({
          newEmail: newEmail.trim(),
          ...(asksCurrentPassword ? { currentPassword: emailCurrentPassword } : {}),
        }),
      });

      setEmailSavedNote('Email updated.');
      setNewEmail('');
      setEmailCurrentPassword('');
      await refetchUser();
    } catch (err) {
      setEmailError(messageFrom(err, 'Could not update email.', signInAgain));
    } finally {
      setEmailSaving(false);
    }
  };

  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [passwordCurrentPassword, setPasswordCurrentPassword] = useState('');
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSavedNote, setPasswordSavedNote] = useState<string | null>(null);

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    // Before the mismatch check, so "Password updated." from the last change does not sit beside it.
    setPasswordSavedNote(null);

    if (newPassword !== confirmNewPassword) {
      setPasswordError('New passwords do not match.');

      return;
    }

    setPasswordSaving(true);
    setPasswordError(null);

    try {
      await fetchJson('/api/account/password', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({
          newPassword,
          ...(asksCurrentPassword ? { currentPassword: passwordCurrentPassword } : {}),
        }),
      });

      setPasswordSavedNote(
        'Password updated. Your other browsers and the phone and desktop apps you signed in on are signed out. Keys you made under API keys still work.',
      );
      setNewPassword('');
      setConfirmNewPassword('');
      setPasswordCurrentPassword('');
      setHasOwnPassword(true);
    } catch (err) {
      setPasswordError(messageFrom(err, 'Could not update password.', signInAgain));
    } finally {
      setPasswordSaving(false);
    }
  };

  const handleDelete = async () => {
    setLoading(true);
    setError(null);

    try {
      await fetchJson('/api/account', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          // Native holds no JWT — it authenticates with a durable API key, which
          // fetchJson attaches as `x-api-key` on its own. Sending `Bearer null` here
          // would break the very client this feature exists for.
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({
          confirmEmail: confirmEmail.trim(),
          ...(needsSuccessor ? { successorEmail: successorEmail.trim() } : {}),
        }),
      });

      // The account stops authenticating immediately, so there is nothing left to
      // stay signed in to: drop the local credential and return to a logged-out app.
      // Without asking about captures still queued on a phone: they can no longer
      // upload, and the deletion just confirmed covers them.
      await logout({ discardUnsentCaptures: true });
    } catch (err) {
      if (err instanceof FetchJsonError && err.status === 409 && err.message === SUCCESSOR_REQUIRED) {
        // The server deleted nothing. Ask who takes over, then the same button tries again.
        setNeedsSuccessor(true);
        setError(
          'You are the only administrator, and other people have accounts on this Memory. Enter the email address of the person who should take over.',
        );
      } else if (err instanceof FetchJsonError && err.status === 409 && err.message === SUCCESSOR_NOT_FOUND) {
        setError('No other account on this Memory uses that email address.');
      } else {
        setError(
          err instanceof FetchJsonError && err.status === 403
            ? DEVICE_SIGN_IN_AGAIN_TO_DELETE
            : 'Could not delete the account. Please try again.',
        );
      }

      setLoading(false);
    }
  };

  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [signOutNote, setSignOutNote] = useState<string | null>(null);

  const handleSignOutEverywhere = async () => {
    setSigningOut(true);
    setSignOutError(null);
    setSignOutNote(null);

    try {
      const result = await fetchJson<{ revokedKeys: number }>('/api/account/sign-out-everywhere', {
        method: 'POST',
        headers: { ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
      });
      const revoked = result?.revokedKeys ?? 0;

      setSignOutNote(
        `Signed out everywhere else. ${revoked === 1 ? '1 API key was' : `${revoked} API keys were`} deleted.`,
      );
      setConfirmingSignOut(false);
    } catch (err) {
      setSignOutError(messageFrom(err, 'Could not sign out everywhere. Please try again.', signInAgain));
    } finally {
      setSigningOut(false);
    }
  };

  const emailStatus = emailError ? (
    <SettingsStatus tone="error">{emailError}</SettingsStatus>
  ) : emailSavedNote ? (
    <SettingsStatus tone="success">{emailSavedNote}</SettingsStatus>
  ) : null;

  const passwordStatus = passwordError ? (
    <SettingsStatus tone="error">{passwordError}</SettingsStatus>
  ) : passwordSavedNote ? (
    <SettingsStatus tone="success">{passwordSavedNote}</SettingsStatus>
  ) : null;

  return (
    <SettingsSection
      title="Account"
      description={email ? <>Signed in as {email}.</> : 'Manage your account.'}
    >
      {needsWebSignIn ? (
        <WebSignInRequired>
          Your email and password can only be changed from a web sign-in; this app signs in with its own
          device key, which cannot change them. Open Companion Memory in a web browser and sign in to change
          them. Deleting your account works from here.
        </WebSignInRequired>
      ) : (
        <>
          {emailManagedByHub ? (
            <SettingsGroup title="Email">
              <SettingsRow
                label={email}
                hint="Your Hub signs you in to Memory with this address, so it can't be changed here."
              />
            </SettingsGroup>
          ) : (
            <SettingsGroup title="Change email" description="You'll use this address to sign in.">
              <SettingsForm onSubmit={handleChangeEmail}>
                {asksCurrentPassword && (
                  <SettingsRow label="Current password" htmlFor="emailCurrentPassword">
                    <PasswordInput
                      id="emailCurrentPassword"
                      autoComplete="current-password"
                      value={emailCurrentPassword}
                      onChange={editAndClearError(setEmailCurrentPassword, setEmailError)}
                      disabled={emailSaving}
                      required
                    />
                  </SettingsRow>
                )}

                <SettingsRow label="New email" htmlFor="newEmail">
                  <EmailInput
                    id="newEmail"
                    autoComplete="email"
                    value={newEmail}
                    onChange={editAndClearError(setNewEmail, setEmailError)}
                    disabled={emailSaving}
                    required
                  />
                </SettingsRow>

                <SettingsFooter status={emailStatus}>
                  <Button type="submit" disabled={emailSaving || newEmail.trim().length === 0}>
                    {emailSaving ? 'Saving…' : 'Update email'}
                  </Button>
                </SettingsFooter>
              </SettingsForm>
            </SettingsGroup>
          )}

          <SettingsGroup
            title={asksCurrentPassword ? 'Change password' : 'Set a password'}
            description={
              asksCurrentPassword
                ? 'Changing your password signs out every other device.'
                : 'This account has no password yet. Set one to also sign in with your email and password.'
            }
          >
            <SettingsForm onSubmit={handleChangePassword}>
              {asksCurrentPassword && (
                <SettingsRow label="Current password" htmlFor="passwordCurrentPassword">
                  <PasswordInput
                    id="passwordCurrentPassword"
                    autoComplete="current-password"
                    value={passwordCurrentPassword}
                    onChange={editAndClearError(setPasswordCurrentPassword, setPasswordError)}
                    disabled={passwordSaving}
                    required
                  />
                </SettingsRow>
              )}

              <SettingsRow label="New password" htmlFor="newPassword">
                <PasswordInput
                  id="newPassword"
                  autoComplete="new-password"
                  minLength={MIN_PASSWORD_LENGTH}
                  value={newPassword}
                  onChange={editAndClearError(setNewPassword, setPasswordError)}
                  disabled={passwordSaving}
                  required
                />
              </SettingsRow>

              <SettingsRow label="Confirm new password" htmlFor="confirmNewPassword">
                <PasswordInput
                  id="confirmNewPassword"
                  autoComplete="new-password"
                  value={confirmNewPassword}
                  onChange={editAndClearError(setConfirmNewPassword, setPasswordError)}
                  disabled={passwordSaving}
                  required
                />
              </SettingsRow>

              <SettingsFooter status={passwordStatus}>
                <Button
                  type="submit"
                  disabled={passwordSaving || newPassword.length === 0 || confirmNewPassword.length === 0}
                >
                  {passwordSaving ? 'Saving…' : asksCurrentPassword ? 'Update password' : 'Set password'}
                </Button>
              </SettingsFooter>
            </SettingsForm>
          </SettingsGroup>

          {companionAvailable || companionAccount ? (
            <CompanionAccountGroup
              authToken={authToken ?? null}
              asksCurrentPassword={asksCurrentPassword}
              signInAgain={signInAgain}
              companionAccount={companionAccount}
              onChanged={() => setAccountVersion((version) => version + 1)}
            />
          ) : null}

          <RecoveryCodesSection requiresPassword={asksCurrentPassword} signInAgain={signInAgain} />

          <SettingsGroup>
            <SettingsRow
              label="Sign out everywhere"
              align="start"
              hint="Signs out every other browser and every phone or desktop app, and deletes the API keys you made under API keys. Apps connected through your Hub keep working. This browser stays signed in."
              control={
                confirmingSignOut ? (
                  <>
                    <Button
                      variant="outline"
                      onClick={() => setConfirmingSignOut(false)}
                      disabled={signingOut}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="destructive"
                      onClick={() => void handleSignOutEverywhere()}
                      disabled={signingOut}
                    >
                      {signingOut ? 'Signing out…' : 'Sign out and delete keys'}
                    </Button>
                  </>
                ) : (
                  <Button variant="outline" onClick={() => setConfirmingSignOut(true)}>
                    Sign out everywhere
                  </Button>
                )
              }
            >
              {signOutError ? <SettingsStatus tone="error">{signOutError}</SettingsStatus> : null}
              {signOutNote ? <SettingsStatus tone="success">{signOutNote}</SettingsStatus> : null}
            </SettingsRow>
          </SettingsGroup>
        </>
      )}

      <SettingsGroup className="mb-[max(1rem,var(--safe-area-bottom))]" cardClassName="border-destructive/40">
        <SettingsRow
          label={
            <span className="inline-flex items-center gap-1.5">
              <TriangleAlert className="size-4 shrink-0 text-destructive" aria-hidden="true" />
              Delete account
            </span>
          }
          align="start"
          hint={
            <>
              Signs you out everywhere immediately. This account, its memories, any files you uploaded and
              everything in its inbox folder are then permanently deleted from this server after{' '}
              {PURGE_GRACE_DESCRIPTION}. This cannot be undone.
            </>
          }
          control={
            <Button variant="destructive" disabled={!email} onClick={() => setOpen(true)}>
              Delete account
            </Button>
          }
        />
      </SettingsGroup>

      <Dialog
        open={open}
        onOpenChange={(next: boolean) => {
          if (next) {
            setOpen(true);
          } else if (!loading) {
            // Refused mid-request, like Cancel: the answer (a 409 asking who takes over) would land
            // in a closed dialog and show up stale on the next open.
            closeDeleteDialog();
          }
        }}
      >
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>Delete your account?</Dialog.Title>
            <Dialog.Description>
              Your access is revoked right away. After {PURGE_GRACE_DESCRIPTION} this account, its memories,
              any files you uploaded and everything in its inbox folder are permanently deleted from this
              server. This cannot be undone.
            </Dialog.Description>
          </Dialog.Header>

          <div className="space-y-4 py-2">
            <div className="grid gap-2">
              <Label htmlFor="confirmEmail">
                Type <span className="font-medium text-foreground">{email}</span> to confirm
              </Label>
              <Input
                id="confirmEmail"
                autoComplete="off"
                inputMode="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder={email}
                value={confirmEmail}
                onChange={(e) => setConfirmEmail(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && matches && !loading && handleDelete()}
              />
            </div>

            {needsSuccessor && (
              <div className="grid gap-2">
                <Label htmlFor="successorEmail">Email of the person who takes over</Label>
                <EmailInput
                  id="successorEmail"
                  autoComplete="off"
                  value={successorEmail}
                  onChange={(e) => setSuccessorEmail(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && matches && !loading && handleDelete()}
                />
              </div>
            )}

            {error ? <p className="text-sm text-destructive">{error}</p> : null}
          </div>

          <Dialog.Footer>
            <Button variant="outline" onClick={closeDeleteDialog} disabled={loading}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleDelete} disabled={!matches || loading}>
              {loading ? 'Deleting…' : 'Delete account'}
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog>
    </SettingsSection>
  );
}
