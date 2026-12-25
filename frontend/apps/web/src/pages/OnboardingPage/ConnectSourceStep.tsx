import { useState } from 'react';

import { useQuery } from '@apollo/client/react';
import { AppWindow, History, Smartphone } from '@ci/shadcn/icons';

import { ConnectedAccountsSection } from '@/components/connect/ConnectedAccountsSection';
import { ProviderConnectDialog } from '@/components/connect/ProviderConnectDialog';
import {
  needsOwnApp,
  OWN_APP_LABEL,
  ServiceIntegrationsSection,
} from '@/components/connect/ServiceIntegrationsSection';
import { SourceCard } from '@/components/connect/SourceCard';
import { BROWSER_TRACKS, CAPTURE_TRACKS } from '@/pages/SourcesPage/DevicesPanel';
import { GET_PROVIDERS, type ProvidersQueryData } from '@/queries';

import { CAPTURE_DOWNLOAD_URL, CHROME_EXTENSION_URL, FIREFOX_EXTENSION_URL } from './constants';
import { StepHeader } from './StepHeader';

// The lists are imported from the panels that own them, so setup and
// /sources cannot drift apart.

interface ConnectSourceStepProps {
  /** Whether the import step comes next. It is left out where importing is switched off. */
  importFollows: boolean;
}

export function ConnectSourceStep({ importFollows }: ConnectSourceStepProps) {
  const [dialogProviderId, setDialogProviderId] = useState<string | null>(null);

  // What this step may promise, read from the answer the cards below are marked
  // from. Email comes in by itself only where the server can sign people in for
  // these services, and a server without CI Portal credentials, such as Memory
  // Desktop's, reports every one of them as `localOnly`. A single marked service
  // does not settle it: Spotify has no shared sign-in on a Hub either.
  // While the answer is on its way, or if it never comes, neither is true and
  // the step promises nothing.
  const { data } = useQuery<ProvidersQueryData>(GET_PROVIDERS, { fetchPolicy: 'cache-and-network' });
  const providers = data?.providers.edges.map(({ node }) => node) ?? [];
  const sharedSignIn = providers.some(({ authType, localOnly }) => authType === 'oauth2' && !localOnly);
  const ownAppNeeded = !sharedSignIn && providers.some(needsOwnApp);

  const openCaptureDownload = () => window.open(CAPTURE_DOWNLOAD_URL, '_blank', 'noopener,noreferrer');

  return (
    <div className="space-y-6 w-full mx-auto">
      <StepHeader
        title="Connect a source"
        description={
          sharedSignIn
            ? 'Pull your email and calendar in automatically.'
            : ownAppNeeded && importFollows
              ? 'You can import email, calendar and photos as files in the next step.'
              : 'Choose what goes into your memory.'
        }
      />

      <div className="space-y-4 max-w-5xl mx-auto w-full">
        <p className="text-lg sm:text-xl leading-snug text-muted-foreground text-center px-2">
          On the computer you use most, download Companion Capture. It streams screenshots and activity logs
          into your memory.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 md:gap-4">
          <SourceCard
            logo="/branding/mac/logo.svg"
            name="macOS"
            tracks={CAPTURE_TRACKS}
            onSelect={openCaptureDownload}
          />
          <SourceCard
            logo="/branding/windows/logo.svg"
            name="Windows"
            tracks={CAPTURE_TRACKS}
            onSelect={openCaptureDownload}
          />
          <SourceCard
            logo="/branding/linux/logo.svg"
            name="Linux"
            tracks={CAPTURE_TRACKS}
            onSelect={openCaptureDownload}
          />
        </div>
      </div>

      <div className="space-y-4 max-w-5xl mx-auto w-full">
        <p className="text-lg sm:text-xl leading-snug text-muted-foreground text-center px-2">
          Want your memory to include desktop or mobile browser history? Get the browser extension.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 md:gap-4">
          <SourceCard
            logo="/branding/chrome/logo.svg"
            name="Chrome"
            tracks={BROWSER_TRACKS}
            onSelect={() => window.open(CHROME_EXTENSION_URL, '_blank', 'noopener,noreferrer')}
          />
          <SourceCard
            logo="/branding/firefox/logo.svg"
            name="Firefox"
            tracks={BROWSER_TRACKS}
            onSelect={() => window.open(FIREFOX_EXTENSION_URL, '_blank', 'noopener,noreferrer')}
          />
          <SourceCard
            logo="/branding/ios/logo.svg"
            name="iPhone & iPad"
            tracks={[
              { icon: Smartphone, label: 'Mobile browsing' },
              { icon: AppWindow, label: 'App usage' },
              { icon: History, label: 'Screen time' },
            ]}
            // The iOS app is a closed preview, so there is nothing public to
            // download: an inert "coming soon" card, not a link to a page that
            // has no iPhone build on it.
            comingSoon
          />
        </div>
      </div>

      <div className="space-y-4 max-w-5xl mx-auto w-full">
        <p className="text-lg sm:text-xl leading-snug text-muted-foreground text-center px-2">
          Connect an account you already use.
          {sharedSignIn && ' Email, calendar, photos, and social history come in automatically.'}
          {ownAppNeeded &&
            ` Where a card says “${OWN_APP_LABEL}”, you first create an app with that service. Choose the card to see how. You finish in Settings after setup.`}
        </p>
        <ConnectedAccountsSection />
        <ServiceIntegrationsSection
          variant="onboarding"
          onProviderSelect={(rawId) => setDialogProviderId(rawId)}
        />
      </div>

      <ProviderConnectDialog
        rawProviderId={dialogProviderId}
        open={dialogProviderId != null}
        resumeOnboarding
        onOpenChange={(open) => {
          if (!open) {
            setDialogProviderId(null);
          }
        }}
        onConnected={() => {
          setDialogProviderId(null);
        }}
      />
    </div>
  );
}
