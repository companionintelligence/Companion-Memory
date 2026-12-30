import { usePageTitle } from '@ci/common';
import { Archive, ArrowRight, CloudDownload, ScanLine } from '@ci/shadcn/icons';
import { Link, useSearchParams } from 'react-router-dom';

import { useFeatures } from '@/common/feature';
import { PageContent } from '@/components/layout';
import { useSessionAuth } from '@/hooks/useSessionAuth';

import { BackupGuide } from './BackupGuide';

const paths = [
  {
    key: 'paper',
    label: 'Paper records',
    icon: ScanLine,
    example: 'Receipts, warranties and letters',
    task: 'Lay one document flat. Frame all four corners and review each page. Add a title, type and the date on the paper, then save the PDF.',
    to: '/scan',
    action: 'Scan a document',
    verify:
      'Open Content and check the PDF page order. Look for searchable passages, then search for a phrase from the middle of the document.',
  },
  {
    key: 'export',
    label: 'Files and exports',
    icon: Archive,
    example: 'A photo archive or a service export',
    task: 'Request an export from the original service. Keep an untouched, protected copy. In Import, choose the matching service and start with the smallest complete export.',
    to: '/sources/import',
    action: 'Choose an importer',
    verify:
      'Open Import history. Compare successful, skipped and failed items. Check a few originals from different dates in Memory.',
  },
  {
    key: 'service',
    label: 'An online account',
    icon: CloudDownload,
    example: 'Mail, calendars or cloud files',
    task: 'Select one service and check the account name and requested permissions. Connect only the data you want in Memory. Sync can start immediately after consent.',
    to: '/sources/connect',
    action: 'Review services',
    verify:
      'Check the account name and latest sync. Look up an old item and a recent one. A connected account can still have downloads waiting.',
  },
];

export default function UncloudPage() {
  usePageTitle('Uncloud and organize - Companion Memory');
  const { isFeatureEnabled } = useFeatures();
  const { headers, ready } = useSessionAuth();
  const [params] = useSearchParams();
  const available = paths.filter((p) => p.key !== 'export' || isFeatureEnabled('import.page'));
  const path = available.find((p) => p.key === params.get('from'));
  const verify = params.get('step') === 'verify';

  return (
    <PageContent>
      <div className="mx-auto w-full max-w-2xl space-y-6 px-2 pb-12 leading-6">
        <header className="space-y-2">
          <p className="text-sm text-muted-foreground">Step {!path ? 1 : verify ? 3 : 2} of 3</p>
          <h1 className="text-2xl font-semibold">Uncloud and organize</h1>
          <p>
            Bring one record home, find it again and prove you can recover it before moving a whole
            collection.
          </p>
        </header>
        {!path ? (
          <>
            <h2 className="text-lg font-semibold">What would you like to bring in?</h2>
            <div className="divide-y border-y">
              {available.map(({ key, label, example, icon: Icon }) => (
                <Link
                  key={key}
                  to={'?from=' + key}
                  className="flex min-h-16 items-center gap-4 px-1 py-4 hover:bg-muted"
                >
                  <Icon className="size-6 shrink-0" />
                  <span className="flex-1">
                    <span className="block font-semibold">{label}</span>
                    <span className="text-sm text-muted-foreground">{example}</span>
                  </span>
                  <ArrowRight className="size-4" />
                </Link>
              ))}
            </div>
            <p className="text-sm">
              Keep the originals. A connection or sync alone does not protect against accidental deletion.
            </p>
          </>
        ) : (
          <>
            <Link to="/uncloud" className="inline-block text-sm underline">
              Choose another source
            </Link>
            <h2 className="text-lg font-semibold">{path.label}</h2>
            {verify ? (
              <>
                <p>{path.verify}</p>
                <BackupGuide headers={headers} ready={ready} />
              </>
            ) : (
              <>
                <p>
                  Check you’re signed into your own Hub. In{' '}
                  <Link className="underline" to="/settings/privacy">
                    Privacy
                  </Link>
                  , review where text goes for indexing and which assistants have access. Use a harmless
                  sample first.
                </p>
                <p>{path.task}</p>
                <Link
                  className="inline-flex min-h-11 items-center gap-2 rounded-md bg-primary px-4 font-medium text-primary-foreground"
                  to={path.to}
                >
                  {path.action}
                  <ArrowRight className="size-4" />
                </Link>
                <p>
                  After saving, come back to this guide.{' '}
                  <Link className="underline" to={'?from=' + path.key + '&step=verify'}>
                    Check retrieval and backup
                  </Link>
                </p>
              </>
            )}
          </>
        )}
      </div>
    </PageContent>
  );
}
