import type { BaseSyntheticEvent } from 'react';

import { Button } from '@ci/shadcn';
import { Link, useSearchParams } from 'react-router-dom';

import { AccountCard, AccountDivider } from '@/components/AccountCard';
import { OidcButton } from '@/components/OidcButton';
import { useAuth } from '@/hooks';

import { SignupForm, type SignupFormData } from './SignupForm';

export function SignupPage() {
  const [, { signup }] = useAuth();
  const [searchParams] = useSearchParams();
  const oidcError = searchParams.get('error');

  const handleSubmit = async (data: SignupFormData, e?: BaseSyntheticEvent) => {
    e?.preventDefault();

    await signup(data.name, data.email, data.password, data.signup_code);
  };

  return (
    <AccountCard
      title="Create an account"
      footer={
        <>
          Already have an account?{' '}
          <Button variant="link" className="min-h-11 p-0 underline" asChild>
            <Link to="/login">Log in</Link>
          </Button>
        </>
      }
    >
      <SignupForm onSubmit={handleSubmit} />
      <AccountDivider />
      {oidcError && (
        <p className="text-destructive mb-2 text-center text-sm">Sign up failed. Please try again.</p>
      )}
      <OidcButton label="Sign up with CI Portal" variant="outline" />
    </AccountCard>
  );
}
