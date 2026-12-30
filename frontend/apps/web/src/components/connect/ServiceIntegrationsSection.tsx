import { useRef, useState } from 'react';

import { gql } from '@apollo/client';
import { useQuery } from '@apollo/client/react';
import { GlobalUID, getWebOrigin } from '@ci/common';
import { cn, Dialog, Button, Input } from '@ci/shadcn';
import {
  Activity,
  Award,
  Bookmark,
  Calendar,
  CircleUser,
  Contact,
  Files,
  FileText,
  Folder,
  Hash,
  Heart,
  Image,
  ListMusic,
  Mail,
  MessageSquare,
  Music,
  Package,
  Play,
  Plus,
  Search,
  ShoppingBag,
  Table,
  Timer,
  Users,
  Video,
} from '@ci/shadcn/icons';
import { useNavigate } from 'react-router-dom';

import { SourceCard, type TrackedObject } from '@/components/connect/SourceCard';
import { useBlueBubblesStatus } from '@/components/connect/useBlueBubblesStatus';
import {
  GET_OAUTH_CALLBACK_URL,
  GET_PROVIDERS,
  type OAuthCallbackUrlQueryData,
  type ProvidersQueryData,
} from '@/queries';

interface ConnectionsQueryData {
  connections: {
    edges: Array<{
      node: {
        id: string;
        name: string | null;
        active: boolean;
        needsReauth: boolean;
        providerId: string;
        syncState: unknown;
      };
    }>;
  };
}

const GET_CONNECTIONS = gql`
  query GetConnectionsForOnboarding {
    connections {
      edges {
        node {
          id
          name
          active
          needsReauth
          providerId
          syncState
        }
      }
    }
  }
`;

/**
 * When this connection last actually pulled something.
 *
 * `syncState` is an untyped JSON column the connection runner owns; the server
 * reads `lastSyncedAt` off it for its own summaries, so this reads the same
 * key rather than inventing a second convention. Anything else in there is
 * none of this card's business.
 */
function lastSyncedAt(syncState: unknown): string | null {
  if (syncState == null || typeof syncState !== 'object') {
    return null;
  }

  const value = (syncState as { lastSyncedAt?: unknown }).lastSyncedAt;

  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

export interface ServiceProviderConfig {
  rawId: string;
  logo: string;
  /** The service, as someone would say it out loud. */
  name: string;
  /** Offered data types, independent of which ones an account has selected. */
  tracks: TrackedObject[];
  disabled?: boolean;
  /** Says where the listed permissions go in the person's own app, when that is not obvious. */
  permissionsStep?: string;
}

/** Connection GraphQL historically returned raw UUIDs; accept encoded or raw provider ids. */
function toRawProviderId(providerId: string): string {
  try {
    return GlobalUID.parse('provider', providerId);
  } catch {
    return providerId;
  }
}

export const SERVICE_PROVIDERS: ServiceProviderConfig[] = [
  {
    rawId: '0198779b-3c33-73da-84e5-82e0df145260',
    logo: '/branding/microsoft/logo.svg',
    name: 'Microsoft',
    tracks: [
      { icon: Mail, label: 'Outlook mail' },
      { icon: Calendar, label: 'Calendar' },
      { icon: Folder, label: 'OneDrive files' },
    ],
  },
  {
    rawId: '0198779b-182c-716e-9275-b81d99a47fdb',
    logo: '/branding/google/logo.svg',
    name: 'Google',
    tracks: [
      { icon: Mail, label: 'Gmail' },
      { icon: Calendar, label: 'Calendar' },
      { icon: Contact, label: 'Contacts' },
      { icon: Folder, label: 'Drive files' },
      { icon: Play, label: 'YouTube likes & playlists' },
      { icon: Video, label: 'YouTube subscriptions' },
      { icon: Activity, label: 'YouTube channel activity' },
    ],
  },
  {
    rawId: 'dbb8002f-12da-4cd9-b02b-37db7791a900',
    logo: '/branding/meta/logo.svg',
    name: 'Meta',
    tracks: [
      { icon: MessageSquare, label: 'Facebook posts' },
      { icon: Image, label: 'Photos' },
      { icon: Video, label: 'Videos' },
    ],
  },
  {
    rawId: '019cbaf2-d789-7723-aada-7e3d709663f5',
    logo: '/branding/spotify/logo.svg',
    name: 'Spotify',
    tracks: [
      { icon: Music, label: 'Recently played' },
      { icon: ListMusic, label: 'Playlists' },
      { icon: Heart, label: 'Saved tracks & shows' },
      { icon: Bookmark, label: 'Saved episodes & audiobooks' },
      { icon: Users, label: 'Top artists' },
    ],
  },
  {
    rawId: '019d6470-f9e1-720f-a3ce-299842abaece',
    logo: '/branding/steam/logo.svg',
    name: 'Steam',
    tracks: [
      { icon: Package, label: 'Game library' },
      { icon: Timer, label: 'Playtime' },
      { icon: Award, label: 'Achievements' },
      { icon: Users, label: 'Friends' },
    ],
  },
  {
    rawId: '019d7a32-e4b0-7f01-b5c2-8a1d3e6f9c04',
    logo: '/branding/github/logo.svg',
    name: 'GitHub',
    tracks: [{ icon: Activity, label: 'Recent activity events' }],
  },
  {
    rawId: '019e3d77-c6e3-8f14-da06-2b5f7c0e1d19',
    logo: '/branding/signal/logo.svg',
    name: 'Signal',
    tracks: [
      { icon: MessageSquare, label: 'Messages' },
      { icon: Contact, label: 'Contacts' },
    ],
  },
  {
    rawId: '019e3c66-b5d2-7f03-c9e5-1a4f6b9d0c08',
    logo: '/branding/slack/logo.svg',
    name: 'Slack',
    tracks: [
      { icon: MessageSquare, label: 'Messages' },
      { icon: Hash, label: 'Channels' },
    ],
    // Slack keeps bot and user permissions apart, and the sign-in asks for the user ones.
    permissionsStep: 'Under OAuth & Permissions, add these as User Token Scopes.',
  },
  {
    rawId: '019e2b55-a4c1-7f02-b8d4-0c3e5a8f6b07',
    logo: '/branding/reddit/logo.svg',
    name: 'Reddit',
    tracks: [
      { icon: MessageSquare, label: 'Posts & comments' },
      { icon: Bookmark, label: 'Saved' },
    ],
  },
  {
    rawId: '01a10dc2-7dc5-7d4c-b3ab-7d3caaf7ebd3',
    logo: '/branding/dropbox/logo.svg',
    name: 'Dropbox',
    tracks: [{ icon: Files, label: 'Files & documents' }],
  },
  {
    rawId: 'discord',
    logo: '/branding/discord/logo.svg',
    name: 'Discord',
    tracks: [
      { icon: MessageSquare, label: 'Messages' },
      { icon: Hash, label: 'Servers & channels' },
    ],
    disabled: true,
  },
  {
    rawId: 'instagram',
    logo: '/branding/instagram/logo.svg',
    name: 'Instagram',
    tracks: [
      { icon: Image, label: 'Photos' },
      { icon: Video, label: 'Stories & reels' },
      { icon: MessageSquare, label: 'Comments' },
    ],
    disabled: true,
  },
  {
    rawId: 'shopify',
    logo: '/branding/shopify/logo.svg',
    name: 'Shopify',
    tracks: [
      { icon: ShoppingBag, label: 'Orders' },
      { icon: Package, label: 'Products' },
    ],
    disabled: true,
  },
  {
    rawId: 'x',
    logo: '/branding/x/logo.svg',
    name: 'X',
    tracks: [
      { icon: MessageSquare, label: 'Posts' },
      { icon: Heart, label: 'Likes' },
      { icon: Users, label: 'Follows' },
    ],
    disabled: true,
  },
  {
    rawId: 'linkedin',
    logo: '/branding/linkedin/logo.svg',
    name: 'LinkedIn',
    tracks: [
      { icon: Users, label: 'Connections' },
      { icon: CircleUser, label: 'Positions' },
      { icon: MessageSquare, label: 'Posts' },
    ],
    disabled: true,
  },
  {
    rawId: 'notion',
    logo: '/branding/notion/logo.svg',
    name: 'Notion',
    tracks: [
      { icon: FileText, label: 'Pages' },
      { icon: Table, label: 'Databases' },
    ],
    disabled: true,
  },
  {
    rawId: 'twitch',
    logo: '/branding/twitch/logo.svg',
    name: 'Twitch',
    tracks: [
      { icon: Video, label: 'Watch history' },
      { icon: Users, label: 'Follows' },
    ],
    disabled: true,
  },
];

type ListedProvider = ProvidersQueryData['providers']['edges'][number]['node'];

/** How a card marks a service that {@link needsOwnApp}, on the Services page and in setup. */
export const OWN_APP_LABEL = 'Needs your own developer app';

/**
 * Whether a service connects only through an OAuth app this person creates with it.
 *
 * `localOnly` alone is not that signal: the server forces it true for every
 * oauth2 provider while there are no CI Portal credentials, but Signal is
 * seeded `local_only` for its own reason (signal-cli runs on the appliance's
 * network, there is no cloud proxy) and signs in with an API key that its
 * provider page asks for — an "OAuth Setup" dialog for it described an app
 * that does not exist.
 */
export function needsOwnApp({ authType, localOnly, providerKeys }: ListedProvider): boolean {
  return authType === 'oauth2' && localOnly && !providerKeys;
}

interface ServiceOption {
  name: string;
  logo?: string;
  tracks: TrackedObject[];
  disabled?: boolean;
  count: number;
  pausedCount?: number;
  needsSetup?: boolean;
  activity?: { label: 'fetched' | 'last activity'; at: string };
  onSelect: () => void;
}

function ServicePicker({ services }: { services: ServiceOption[] }) {
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const terms = query
    .trim()
    .toLowerCase()
    .replace(/\be-?mail\b/g, 'mail')
    .split(/\s+/);
  const matches = services.filter(({ name, tracks }) => {
    const text = [name, ...tracks.map((track) => track.label)].join(' ').toLowerCase();

    return terms.every((term) => text.includes(term));
  });
  const available = matches.filter((service) => !service.disabled);
  const upcoming = matches.filter((service) => service.disabled);

  return (
    <section className="@container/services space-y-3" aria-label="Add a service">
      <div className="flex flex-col gap-2 @lg/services:flex-row @lg/services:items-center @lg/services:justify-between">
        <h3 className="text-base font-semibold">Add a service</h3>
        <div className="relative @lg/services:w-64">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            ref={search}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search services or data"
            aria-label="Search services"
            className="pl-8"
          />
        </div>
      </div>
      {available.length > 0 && (
        <div className="grid grid-cols-1 gap-2 @2xl/services:grid-cols-2">
          {available.map(({ name, logo, tracks, count, pausedCount, activity, needsSetup, onSelect }) => (
            <button
              key={name}
              type="button"
              onClick={onSelect}
              className="group flex min-w-0 cursor-pointer items-center gap-3 rounded-lg border border-border bg-card px-3 py-2.5 text-left text-card-foreground transition-colors hover:border-primary/50 hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            >
              <span
                className={cn(
                  'flex size-8 shrink-0 items-center justify-center rounded-md p-1.5',
                  logo ? 'bg-white ring-1 ring-black/5' : 'bg-muted text-muted-foreground',
                )}
              >
                {logo ? (
                  <img src={logo} alt="" className="size-full object-contain" />
                ) : (
                  <MessageSquare aria-hidden className="size-full" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-sm font-semibold">{name}</span>{' '}
                  {count > 0 && (
                    <span className="text-xs font-medium text-green-700 dark:text-green-400">
                      {count === 1 ? 'Connected' : `${count} connected`}
                      {activity && (
                        <time dateTime={activity.at}>
                          {' '}
                          · {activity.label} {new Date(activity.at).toLocaleDateString()}
                        </time>
                      )}
                    </span>
                  )}
                  {Boolean(pausedCount) && (
                    <span className="text-xs text-muted-foreground">{pausedCount} paused</span>
                  )}
                  {needsSetup && <span className="text-xs text-muted-foreground">{OWN_APP_LABEL}</span>}
                </span>{' '}
                <span className="block text-xs leading-5 text-muted-foreground">
                  {tracks.map((track) => track.label).join(' · ')}
                </span>
              </span>
              <span className="sr-only">
                {needsSetup
                  ? 'Set up your developer app'
                  : !logo
                    ? 'Open settings'
                    : count || pausedCount
                      ? 'Add another account'
                      : 'Connect'}
              </span>
              <Plus
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground"
              />
            </button>
          ))}
        </div>
      )}
      {upcoming.length > 0 && (
        <details className="text-sm text-muted-foreground" open={Boolean(query.trim())}>
          <summary className="cursor-pointer py-1 hover:text-foreground">
            Coming soon ({upcoming.length})
          </summary>
          <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-2">
            {upcoming.map(({ name, logo }) => (
              <li key={name} className="flex items-center gap-1.5">
                <img className="size-5 rounded bg-white p-0.5" src={logo} alt="" />
                {name}
              </li>
            ))}
          </ul>
        </details>
      )}
      {matches.length === 0 && (
        <p role="status" className="text-sm text-muted-foreground">
          No services match your search.{' '}
          <button
            type="button"
            className="cursor-pointer underline underline-offset-2"
            onClick={() => {
              setQuery('');
              search.current?.focus();
            }}
          >
            Clear search
          </button>
        </p>
      )}
    </section>
  );
}

interface SetupProviderState {
  name: string;
  appSetupUrl: string | null;
  scopes: string[] | null;
  permissionsStep?: string;
}

interface ServiceIntegrationsSectionProps {
  variant?: 'page' | 'onboarding';
  paused?: readonly { providerId: string }[];
  onProviderSelect?: (rawProviderId: string) => void;
}

export function ServiceIntegrationsSection({
  variant = 'page',
  paused = [],
  onProviderSelect,
}: ServiceIntegrationsSectionProps) {
  const navigate = useNavigate();
  const { data: providersData } = useQuery<ProvidersQueryData>(GET_PROVIDERS, {
    fetchPolicy: 'cache-and-network',
  });
  const { data: connectionsData } = useQuery<ConnectionsQueryData>(GET_CONNECTIONS, {
    fetchPolicy: 'cache-and-network',
  });
  const { data: oauthData } = useQuery<OAuthCallbackUrlQueryData>(GET_OAUTH_CALLBACK_URL);
  const blueBubbles = useBlueBubblesStatus();

  const callbackUrl = oauthData?.oAuthCallbackUrl ?? `${getWebOrigin()}/oauth/callback`;

  const [setupProvider, setSetupProvider] = useState<SetupProviderState | null>(null);

  const connectionsCount: Record<string, number> = {};
  const lastSyncByProvider: Record<string, string> = {};

  connectionsData?.connections.edges.forEach(({ node: c }) => {
    if (!c.active || c.needsReauth) {
      return;
    }

    const rawId = toRawProviderId(c.providerId);
    connectionsCount[rawId] = (connectionsCount[rawId] ?? 0) + 1;

    // Only successful fetches set lastSyncedAt. Account edits and transforms have their own clocks.
    const synced = lastSyncedAt(c.syncState);

    if (
      synced &&
      (lastSyncByProvider[rawId] == null || Date.parse(synced) > Date.parse(lastSyncByProvider[rawId]))
    ) {
      lastSyncByProvider[rawId] = synced;
    }
  });

  const providerMap = new Map(
    providersData?.providers.edges.map(({ node }) => [toRawProviderId(node.id), node]),
  );

  const services = SERVICE_PROVIDERS.map((config) => {
    const provider = providerMap.get(config.rawId);
    const needsSetup = provider != null && needsOwnApp(provider);

    function onSelect() {
      if (needsSetup) {
        setSetupProvider({
          name: provider.name ?? config.name,
          appSetupUrl: provider.appSetupUrl,
          scopes: provider.scopes,
          permissionsStep: config.permissionsStep,
        });
      } else if (onProviderSelect) {
        onProviderSelect(config.rawId);
      } else {
        navigate(`/providers/${config.rawId}`);
      }
    }

    const at = lastSyncByProvider[config.rawId];

    return {
      ...config,
      count: connectionsCount[config.rawId] ?? 0,
      pausedCount: paused.filter((row) => row.providerId === config.rawId).length,
      activity: at ? { label: 'fetched' as const, at } : undefined,
      needsSetup,
      onSelect,
    };
  });

  return (
    <>
      {variant === 'onboarding' ? (
        <div className="grid max-w-6xl grid-cols-1 gap-2 sm:grid-cols-2 md:gap-4 lg:grid-cols-3">
          {services.map((service) => (
            <SourceCard
              key={service.rawId}
              logo={service.logo}
              name={service.name}
              tracks={service.tracks}
              count={service.count}
              requirement={service.needsSetup ? OWN_APP_LABEL : undefined}
              comingSoon={service.disabled}
              onSelect={service.onSelect}
            />
          ))}
        </div>
      ) : (
        <ServicePicker
          services={[
            ...services,
            // BlueBubbles is configured on the appliance, outside the OAuth catalog.
            {
              name: 'BlueBubbles',
              tracks: [
                { icon: MessageSquare, label: 'iMessage & SMS' },
                { icon: Contact, label: 'Contacts' },
              ],
              count: blueBubbles.enabled ? 1 : 0,
              activity:
                blueBubbles.lastActivityAt && Number.isFinite(Date.parse(blueBubbles.lastActivityAt))
                  ? { label: 'last activity', at: blueBubbles.lastActivityAt }
                  : undefined,
              onSelect: () => navigate('/settings/bluebubbles'),
            },
          ]}
        />
      )}

      <Dialog open={setupProvider != null} onOpenChange={() => setSetupProvider(null)}>
        <Dialog.Content className="max-h-[85dvh] overflow-y-auto sm:max-w-[500px] [&>button]:cursor-pointer">
          <Dialog.Header>
            <Dialog.Title>{setupProvider?.name} — OAuth Setup</Dialog.Title>
            <Dialog.Description>
              This service needs your own developer app, also called an OAuth app.{' '}
              {setupProvider?.appSetupUrl && (
                <a
                  href={setupProvider.appSetupUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-foreground underline underline-offset-2"
                >
                  Open {setupProvider.name} setup guide
                </a>
              )}
            </Dialog.Description>
          </Dialog.Header>
          <ol className="ml-5 list-decimal space-y-3 text-sm">
            <li>
              Create a web app and register this exact callback URL.
              <code className="mt-1 block select-all break-all rounded bg-muted p-2 text-xs">
                {callbackUrl}
              </code>
            </li>
            {setupProvider?.scopes && setupProvider.scopes.length > 0 && (
              <li>
                {setupProvider.permissionsStep ?? 'Enable these permissions if prompted.'}
                <ul className="mt-1 space-y-1">
                  {setupProvider.scopes.map((scope) => (
                    <li key={scope}>
                      <code className="break-all rounded bg-muted px-1 py-0.5 text-xs">{scope}</code>
                    </li>
                  ))}
                </ul>
              </li>
            )}
            {variant === 'onboarding' ? (
              <>
                {/* No link: until setup is finished, Settings only leads back to it (RequireOnboarded). */}
                <li>
                  Generate a client secret. Once setup is done, save it with the client ID in Settings → OAuth
                  credentials.
                </li>
                <li>Then open Sources → Services and select {setupProvider?.name} to connect.</li>
              </>
            ) : (
              <>
                <li>
                  Generate a client secret. Save it with the client ID in{' '}
                  <a href="/settings/oauth" className="underline underline-offset-2">
                    Settings → OAuth credentials
                  </a>
                  .
                </li>
                <li>Return to Services and select {setupProvider?.name} to connect.</li>
              </>
            )}
          </ol>
          <Dialog.Footer>
            <Button variant="outline" onClick={() => setSetupProvider(null)}>
              Close
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog>
    </>
  );
}

export { GET_CONNECTIONS as GET_CONNECTIONS_LIGHT };
