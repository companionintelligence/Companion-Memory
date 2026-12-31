import type { BaseSyntheticEvent } from 'react';
import { useEffect, useState } from 'react';

import { Alert, Button } from '@ci/shadcn';
import { AlertCircleIcon, Mail } from '@ci/shadcn/icons';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { AccountCard, AccountDivider } from '@/components/AccountCard';
import { OidcButton } from '@/components/OidcButton';
import { RecoveryForm } from '@/components/RecoveryForm';
import { useAuth } from '@/hooks';
import { HUB_OWNER_FIRST_COPY, isFirstAccountRefusal } from '@/lib/hubOwnerFirst';
import { hasPendingPortalOidc } from '@/pages/DeviceConnectPage/oidc';

import { LoginForm, type LoginFormData } from './LoginForm';

/**
 * What the `?error=` key from the OIDC callback means to the person reading it.
 * Every key not listed here is a transport or protocol failure ("try again" is
 * the honest advice); the listed ones are admission decisions, where trying
 * again would only produce the same answer.
 */
function oidcErrorMessage(code: string): string {
  if (isFirstAccountRefusal(code)) {
    return HUB_OWNER_FIRST_COPY[code].body;
  }

  switch (code) {
    case 'signup_code_required':
      return 'This Companion Memory already belongs to someone. Ask its owner for an invitation, or sign in with your email and password.';
    case 'account_exists':
    case 'account_linked_elsewhere':
      return 'An account with this email already exists on this Companion Memory. Sign in with your email and password instead.';
    case 'email_unverified':
      return 'Your Companion account email has not been verified yet. Verify it, then sign in again.';
    default:
      return 'Sign in failed. Please try again.';
  }
}

/**
 * What to say when the sign-in is all that stands between a Companion account callback
 * (`?registration=`) and its settings page: the browser the Portal sends the person back to is
 * often not signed in here, as for Memory Desktop.
 */
function registrationNotice(from: string | undefined): string | null {
  const match = /^\/settings\/companion-account\?(?:.*&)?registration=([a-z]+)/.exec(from ?? '');

  if (!match) {
    return null;
  }

  return match[1] === 'added'
    ? 'This Memory was added to your Companion account. Sign in to see it, or return to the app you started from.'
    : 'This Memory was not added to your Companion account. Sign in to try again.';
}

export function LoginPage() {
  const [{ error }, { login }] = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const location = useLocation();

  // Safari often reopens `/` → we used to dump that on this page, dropping the
  // Portal PKCE resume that only DeviceConnectPage runs.
  useEffect(() => {
    if (hasPendingPortalOidc()) {
      navigate('/device-connect', { replace: true });
    }
  }, [navigate]);
  const oidcError = searchParams.get('error');

  // Where ProtectedRoute sent us from (e.g. a /shared/<token> deep link). The
  // OIDC sign-in is a full-page navigation that discards router state, so carry
  // the destination through as a query param the callback can return to.
  const from = (location.state as { from?: string } | null)?.from;
  const registration = registrationNotice(from);
  // CI Portal (OIDC) is the primary sign-in path. Email/password is kept behind
  // an opt-in toggle rather than shown as the default, so it isn't the first
  // thing users try where it isn't the configured method.
  const [showPasswordForm, setShowPasswordForm] = useState(false);

  const handleSubmit = async (data: LoginFormData, e?: BaseSyntheticEvent) => {
    e?.preventDefault();

    await login(data.email, data.password);
  };

  return (
    <AccountCard
      title="Log in"
      footer={
        <>
          Don’t have an account?{' '}
          <Button variant="link" className="min-h-11 p-0 underline" asChild>
            <Link to="/signup">Sign up</Link>
          </Button>
        </>
      }
    >
      {error != null && !showPasswordForm && (
        <Alert variant="destructive" className="mb-4">
          <AlertCircleIcon />
          <Alert.Title>
            {error instanceof Error ? error.message : 'Sign in failed. Please try again.'}
          </Alert.Title>
        </Alert>
      )}
      {oidcError && error == null && (
        <p role="alert" className="text-destructive mb-4 text-center text-sm">
          {oidcErrorMessage(oidcError)}
        </p>
      )}

      {registration && (
        <p role="status" className="mb-4 text-center text-sm text-muted-foreground">
          {registration}
        </p>
      )}

      <OidcButton label="Sign in with Companion account" redirect={from} />

      {showPasswordForm ? (
        <>
          <AccountDivider />
          <LoginForm onSubmit={handleSubmit} />
          <RecoveryForm />
        </>
      ) : (
        <Button
          variant="link"
          className="mt-2 h-auto min-h-11 w-full whitespace-normal text-center"
          onClick={() => setShowPasswordForm(true)}
        >
          <Mail aria-hidden />
          Sign in with email instead
        </Button>
      )}
    </AccountCard>
  );
}
