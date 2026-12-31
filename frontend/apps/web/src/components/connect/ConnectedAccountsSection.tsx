import { useMemo, useState } from 'react';

import { useQuery } from '@apollo/client/react';
import { formatBytes, GlobalUID, IEC_UNITS } from '@ci/common';
import { cn } from '@ci/shadcn';
import { AlertCircle, ChevronDown, ChevronRight, RefreshCw } from '@ci/shadcn/icons';
import { Link } from 'react-router-dom';

import { gql } from '@/graphql';

import { SERVICE_PROVIDERS } from './ServiceIntegrationsSection';
import { type AccountCoverage, useConnectionCoverage } from './useConnectionCoverage';
import { useSignInAgain } from './useSignInAgain';
import type { SyncControls } from './useSyncControls';

export interface Provider {
  readonly id: string;
  readonly name?: string | null;
  readonly endpoints: {
    name: string;
    description: string;
  }[];
  readonly providerKeys?: ProviderKeys | null;
  readonly localOnly?: boolean;
  readonly appSetupUrl?: string;
}

export interface ProviderKeys {
  readonly id: string;
  readonly providerId: string;
  readonly clientId: string;
  readonly hasClientSecret: boolean;
  readonly clientSecretHint: string | null;
  readonly userId: string;
}

export interface Connection {
  readonly id: string;
  readonly name?: string | null;
  readonly active: boolean;
  readonly externalId?: string | null;
  readonly accountLabel?: string | null;
  readonly schedule?: string | null;
  readonly tokenExpiry?: Date | null;
  readonly provider?: Provider;
  readonly activeEndpoints?: string[];
  readonly needsReauth: boolean;
  lastSyncedAt?: string;
}

/**
 * Kept character-for-character as `/connections` sent it, so the codegen
 * document map and the Apollo cache entry are the same ones the app already
 * had — this section is a relocation of that page, not a new query.
 */
export const GET_CONNECTIONS = gql(`
  query GetConnections {
    connections {
      edges {
        cursor
        node {
          id
          name
          active
          schedule
          tokenExpiry
          syncState
          activeEndpoints
          providerId
          needsReauth
          externalId
          accountLabel
          provider {
            id
            name
            localOnly
            endpoints {
              name
              description
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        hasPreviousPage
        startCursor
        endCursor
      }
      totalCount
    }
  }
`);

const labels: Record<string, string> = {
  communications: 'Messages',
  events: 'Events',
  people: 'People',
  files: 'File records',
  content: 'Content',
  otherEntities: 'Other entities',
};

const count = new Intl.NumberFormat();
const date = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

function rawId(type: 'provider' | 'connection', id: string) {
  try {
    return GlobalUID.parse(type, id);
  } catch {
    return id;
  }
}

function AccountStatus({ account, coverage }: { account: Connection; coverage?: AccountCoverage }) {
  const failed = coverage?.failedEndpoints ?? [];
  const warning = account.needsReauth || failed.length > 0 || Boolean(coverage?.deferred);
  const failedImports = coverage?.imports?.failed ?? 0;
  const partialImports = coverage?.imports?.partial ?? 0;
  const status = !account.active
    ? 'Paused'
    : account.needsReauth
      ? 'Sign-in ended'
      : failed.length
        ? failed.length === 1
          ? `${failed[0]} failed`
          : `${failed.length} services failed`
        : coverage?.deferred
          ? 'Sync delayed'
          : !coverage
            ? 'Connected'
            : coverage.syncing
              ? 'Syncing'
              : coverage.lastSyncedAt
                ? 'Synced'
                : 'Awaiting sync';

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs @xl:block">
      <span
        className={cn(
          'inline-flex max-w-full items-center gap-1.5 font-medium',
          warning && 'text-amber-800 dark:text-amber-300',
        )}
      >
        {warning ? (
          <AlertCircle className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <span
            aria-hidden
            className={cn(
              'size-1.5 shrink-0 rounded-full bg-muted-foreground',
              account.active &&
                (coverage?.syncing || coverage?.lastSyncedAt) &&
                'bg-emerald-600 dark:bg-emerald-400',
            )}
          />
        )}
        <span className="break-words">{status}</span>
      </span>
      {coverage?.lastSyncedAt && (
        <time
          dateTime={coverage.lastSyncedAt}
          className="block text-muted-foreground"
          title={new Date(coverage.lastSyncedAt).toLocaleString()}
        >
          <span className="sr-only">Last successful sync </span>
          {date.format(new Date(coverage.lastSyncedAt))}
        </time>
      )}
      {(failedImports > 0 || partialImports > 0) && (
        <span className="block basis-full text-amber-800 dark:text-amber-300">
          {[
            failedImports && count.format(failedImports) + ' failed',
            partialImports && count.format(partialImports) + ' partial',
          ]
            .filter(Boolean)
            .join(', ')}{' '}
          {failedImports + partialImports === 1 ? 'import' : 'imports'}
        </span>
      )}
    </div>
  );
}

function CloudImports({ imports }: { imports: AccountCoverage['imports'] }) {
  if (!imports?.total) {
    return null;
  }

  const { total, completed, partial, failed, cancelled } = imports;
  const pending = total - completed - partial - failed - cancelled;
  const states = [
    [completed, 'completed'],
    [partial, 'partial'],
    [failed, 'failed'],
    [cancelled, 'cancelled'],
    [pending, 'in progress'],
  ] as const;

  return (
    <p className="mt-2 text-xs">
      <span className="font-medium">Separate imports</span> ·{' '}
      {states
        .filter(([n]) => n > 0)
        .map(([n, state]) => count.format(n) + ' ' + state)
        .join(', ')}
    </p>
  );
}

function Breakdown({
  coverage,
  endpoints,
  active,
}: {
  coverage: AccountCoverage;
  endpoints: readonly string[];
  active: boolean;
}) {
  return (
    <div className="border-t bg-muted/30 px-4 py-3 text-sm">
      {coverage.records.length ? (
        <dl className="flex flex-wrap gap-x-6 gap-y-2">
          {coverage.records.map((record) => (
            <div key={record.kind} className="flex items-baseline gap-2">
              <dt className="text-muted-foreground">{labels[record.kind] ?? record.kind}</dt>
              <dd className="font-medium tabular-nums">{count.format(record.count)}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p>No records attributed to this account yet.</p>
      )}
      <CloudImports imports={coverage.imports} />
      {coverage.downloads && (
        <p className="mt-2 text-xs">
          {count.format(coverage.downloads.files)} downloaded
          {coverage.downloads.bytes != null && (
            <> · {formatBytes(coverage.downloads.bytes, { units: IEC_UNITS })}</>
          )}
          {' · '}
          {formatBytes(coverage.downloads.stagedBytes, { units: IEC_UNITS })} staged for active imports
          {coverage.downloads.failed > 0 && (
            <span className="mt-1 block text-amber-800 dark:text-amber-300">
              {count.format(coverage.downloads.failed)}{' '}
              {coverage.downloads.failed === 1 ? 'download' : 'downloads'} failed. Remaining download size
              unknown.
            </span>
          )}
        </p>
      )}
      {coverage.deferred != null && coverage.deferred > 0 && (
        <p className="mt-2 text-amber-800 dark:text-amber-300">
          {count.format(coverage.deferred)}{' '}
          {coverage.deferred === 1 ? 'fetched batch is' : 'fetched batches are'} waiting for processing.{' '}
          {active
            ? 'Memory retries automatically. If the delay continues, check storage and account access.'
            : 'Processing will wait until you resume sync.'}
        </p>
      )}
      {coverage.failedEndpoints.length > 0 && (
        <p className="mt-2 text-amber-800 dark:text-amber-300">
          Sync failed for {coverage.failedEndpoints.join(', ')}.{' '}
          {coverage.syncing ? 'Other work is still in progress.' : ''}
        </p>
      )}
      {endpoints.length > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">Selected · {endpoints.join(', ')}</p>
      )}
      <p className="mt-1 text-xs text-muted-foreground">
        Counts include stored records linked to this account. One item can appear under multiple accounts or
        imports. File records can be links.
      </p>
    </div>
  );
}

function AccountRow({
  account,
  coverage,
  loading,
  controls,
}: {
  controls?: SyncControls;
  account: Connection;
  coverage?: AccountCoverage;
  loading: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [action, setAction] = useState<'confirm' | 'saving' | 'error'>();
  const { signInAgain, opening } = useSignInAgain();
  const id = rawId('connection', account.id);
  const provider = account.provider;
  const brand = SERVICE_PROVIDERS.find((item) => item.rawId === rawId('provider', provider?.id ?? ''));
  const name = provider?.name || brand?.name || 'Service';
  const custom = account.name?.trim();
  const label =
    account.accountLabel?.trim() ||
    (custom && custom !== name ? custom : '') ||
    (account.externalId ? `Account ending in ${account.externalId.slice(-4)}` : 'Account name unavailable');
  const detailId = `records-${id}`;
  const href = `/connections/${encodeURIComponent(id)}`;

  const paused = controls?.paused.find((row) => row.id === id);
  const canChange = account.active ? controls?.pausable.includes(id) : paused?.canResume;
  const verb = account.active ? 'Pause' : 'Resume';
  const identity = (
    <>
      {brand ? (
        <img src={brand.logo} className="size-7 shrink-0 rounded-md bg-white object-contain p-1" alt="" />
      ) : (
        <span
          className="grid size-7 shrink-0 place-items-center rounded-md bg-muted text-xs font-semibold"
          aria-hidden
        >
          {name[0]}
        </span>
      )}
      <div className="min-w-0">
        <div className="text-xs text-muted-foreground">{name}</div>
        <span className="block text-sm font-medium [overflow-wrap:anywhere] group-hover:underline">
          {label}
        </span>
      </div>
    </>
  );

  return (
    <li>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-1 gap-y-0.5 px-3 py-2 @xl:grid-cols-[minmax(0,1fr)_9rem_7rem_2rem] @xl:gap-3 @xl:px-4">
        {account.active ? (
          <Link
            className="group flex min-w-0 items-center gap-3 rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
            to={href}
          >
            {identity}
          </Link>
        ) : (
          <div className="flex min-w-0 items-center gap-3">{identity}</div>
        )}
        <div className="col-span-3 col-start-1 row-start-2 pl-10 @xl:col-span-1 @xl:col-start-2 @xl:row-start-1 @xl:pl-0">
          <AccountStatus account={account} coverage={coverage} />
          {account.active && account.needsReauth && (
            <button
              type="button"
              className="mr-3 min-h-8 text-xs font-medium text-primary underline underline-offset-2"
              onClick={() => void signInAgain(id)}
              disabled={opening}
              aria-label={`Sign in again to ${name} ${label}`}
            >
              Sign in again
            </button>
          )}
          {canChange && !action && (
            <button
              type="button"
              className="min-h-8 text-xs font-medium text-primary underline underline-offset-2"
              onClick={() => setAction('confirm')}
              aria-label={verb + ' sync for ' + name + ' ' + label}
            >
              {verb} sync
            </button>
          )}
          {paused && !paused.canResume && (
            <span className="block text-xs text-muted-foreground">
              Check account authorization before resuming.
            </span>
          )}
        </div>
        {coverage ? (
          <button
            type="button"
            aria-label={`Records for ${name} ${label}, ${count.format(coverage.total)}`}
            aria-expanded={expanded}
            aria-controls={expanded ? detailId : undefined}
            onClick={() => setExpanded((v) => !v)}
            className="col-start-2 row-start-1 inline-flex min-h-10 items-center justify-end gap-1 rounded-md px-1 text-sm font-semibold tabular-nums hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring @xl:col-start-3"
          >
            {count.format(coverage.total)}
            <ChevronDown
              className={cn('size-4 text-muted-foreground', expanded && 'rotate-180')}
              aria-hidden
            />
          </button>
        ) : (
          <span className="col-start-2 row-start-1 text-right text-xs text-muted-foreground @xl:col-start-3">
            {loading ? 'Counting…' : 'Unavailable'}
          </span>
        )}
        {account.active && (
          <Link
            to={href}
            aria-label={`Manage ${name} ${label}`}
            className="col-start-3 row-start-1 grid min-h-10 min-w-8 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring @xl:col-start-4"
          >
            <ChevronRight className="size-4" aria-hidden />
          </Link>
        )}
      </div>
      {canChange && controls && action && (
        <div
          className="flex flex-wrap items-center gap-3 border-t bg-muted/30 px-4 py-3 text-sm"
          role="group"
          aria-label={verb + ' sync'}
        >
          <p className="min-w-48 flex-1">
            {action === 'error'
              ? 'Could not confirm this change. Refresh to check the account.'
              : account.active
                ? 'Stop new syncs? Current imports may finish. Your authorization and saved records stay here.'
                : 'Resume automatic sync? This account may start downloading files and importing records immediately.'}
          </p>
          {action !== 'error' && (
            <button
              type="button"
              className="min-h-9 rounded-md bg-primary px-3 text-primary-foreground"
              disabled={action === 'saving'}
              onClick={async () => {
                setAction('saving');
                try {
                  await controls.change(id, account.active);
                  setAction(undefined);
                } catch {
                  setAction('error');
                }
              }}
            >
              {action === 'saving' ? 'Saving…' : 'Confirm ' + verb.toLowerCase()}
            </button>
          )}
          <button
            type="button"
            className="min-h-9 underline"
            disabled={action === 'saving'}
            onClick={() => setAction(undefined)}
          >
            {action === 'error' ? 'Dismiss' : 'Cancel'}
          </button>
        </div>
      )}
      {expanded && coverage && (
        <div id={detailId}>
          <Breakdown coverage={coverage} endpoints={account.activeEndpoints ?? []} active={account.active} />
        </div>
      )}
    </li>
  );
}

export function ConnectedAccountsSection({ controls }: { controls?: SyncControls } = {}) {
  const { data, loading, error, refetch } = useQuery(GET_CONNECTIONS);
  const activeAccounts = useMemo(
    () =>
      (data?.connections.edges.map(({ node }) => node) ?? []).sort(
        (a, b) =>
          (a.provider?.name ?? '').localeCompare(b.provider?.name ?? '') ||
          (a.accountLabel ?? '').localeCompare(b.accountLabel ?? ''),
      ),
    [data],
  );
  const pausedAccounts: Connection[] = (controls?.paused ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    accountLabel: row.accountLabel,
    needsReauth: false,
    active: false,
    activeEndpoints: row.activeEndpoints,
    provider: { id: row.providerId, name: row.providerName, endpoints: [] },
  }));
  const accounts = [
    ...activeAccounts.filter((row) => !pausedAccounts.some((p) => p.id === rawId('connection', row.id))),
    ...pausedAccounts,
  ];
  const { rows, updating, reload } = useConnectionCoverage(accounts.map((a) => a.id).join(','));
  if (loading && !data) {
    return (
      <p className="py-4 text-sm text-muted-foreground" role="status">
        Loading connected accounts…
      </p>
    );
  }

  if (error) {
    return (
      <p className="mb-4 text-sm text-destructive" role="alert">
        Could not load connected accounts.{' '}
        <button type="button" className="underline" onClick={() => void refetch().catch(() => undefined)}>
          Retry
        </button>
      </p>
    );
  }

  if (!accounts.length) {
    return null;
  }

  return (
    <section className="@container mb-6 w-full" aria-labelledby="accounts-title">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 id="accounts-title" className="text-lg font-semibold">
          Connected accounts
        </h3>
        <button
          type="button"
          onClick={() => {
            reload();
            controls?.refresh();
            void refetch().catch(() => undefined);
          }}
          disabled={updating || loading}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-65"
        >
          <RefreshCw className={cn('size-3.5', updating && 'motion-safe:animate-spin')} aria-hidden />
          Refresh
        </button>
      </div>
      {rows === null && (
        <p className="mb-2 text-sm text-muted-foreground" role="status">
          Record counts are unavailable. Refresh to try again.
        </p>
      )}
      <div className="overflow-hidden rounded-xl border bg-card/40">
        <div className="grid grid-cols-[minmax(0,1fr)_auto_2rem] items-center gap-x-2 border-b bg-muted/40 px-3 py-2 text-xs font-medium text-muted-foreground @xl:grid-cols-[minmax(0,1fr)_9rem_7rem_2rem] @xl:gap-3 @xl:px-4">
          <span>Service and account</span>
          <span className="hidden @xl:block">Sync status</span>
          <span className="pr-1 text-right">Records</span>
        </div>
        <ul className="divide-y">
          {accounts.map((account) => (
            <AccountRow
              key={account.id}
              account={account}
              controls={controls}
              coverage={rows?.get(rawId('connection', account.id))}
              loading={rows === undefined}
            />
          ))}
        </ul>
      </div>
      {data?.connections.pageInfo.hasNextPage && (
        <p className="mt-2 text-xs text-muted-foreground">
          Showing {activeAccounts.length} of {data.connections.totalCount} active accounts.
        </p>
      )}
    </section>
  );
}
