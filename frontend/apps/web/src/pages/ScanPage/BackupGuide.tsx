import { useState } from 'react';

import { fetchJson, isTauriPlatform } from '@ci/common';
import { Button } from '@ci/shadcn';
import { HardDrive } from '@ci/shadcn/icons';
import { Link } from 'react-router-dom';

interface Snapshot {
  state: string;
  lastSuccessAt?: string;
  coverage?: string;
}

export function backupMessage(backup?: Snapshot | null) {
  if (!backup) {
    return 'Backup status is unavailable for this account. Ask the Hub administrator to check.';
  }

  if (backup.state === 'not_configured') {
    return 'This Hub has not reported a backup schedule. Check the backup destination and status connection.';
  }

  const when = Date.parse(backup.lastSuccessAt ?? '');
  const last = Number.isFinite(when)
    ? 'Last complete snapshot on ' + new Date(when).toLocaleString() + '.'
    : 'No complete snapshot time is available.';
  if (backup.state !== 'complete') {
    return 'The current backup needs attention. ' + last;
  }

  return last + ' This does not confirm that an individual file can be restored.';
}

export function BackupGuide({ headers, ready }: { headers: Record<string, string>; ready: boolean }) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  // Memory Desktop runs its own server on this computer, and nothing there makes backups.
  const desktop = isTauriPlatform();
  async function check() {
    setBusy(true);
    setMessage('');
    try {
      const result = await fetchJson<{ backup?: Snapshot | null }>('/api/health/operations', {
        headers,
        timeout: 10000,
      });
      setMessage(backupMessage(result?.backup));
    } catch {
      setMessage('Could not check backup status. Reconnect to your Hub or ask your administrator.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="protect" className="space-y-3">
      <h2 className="flex items-center gap-2 text-lg font-semibold" id="protect">
        <HardDrive className="size-5" />
        Protect your copy
      </h2>
      <ol className="list-decimal space-y-3 pl-5 text-sm leading-6">
        <li>
          Open the original in{' '}
          <Link className="underline" to="/memory/content">
            Content
          </Link>
          . Check every page and search for a distinctive phrase.
        </li>
        {desktop ? (
          <li>
            Memory Desktop doesn’t make backups. Export your data in{' '}
            <Link className="underline" to="/settings/data">
              Your data
            </Link>{' '}
            and keep the file on a separate encrypted drive.
          </li>
        ) : (
          <>
            <li>
              Have your Hub administrator schedule Memory backups to a separate encrypted drive. Include the
              database, file storage and recovery keys.
            </li>
            <li>
              In{' '}
              <Link className="underline" to="/settings/status">
                System status
              </Link>
              , look for a complete backup made after the import. Only administrators can see backup status.
            </li>
          </>
        )}
        <li>
          {desktop
            ? 'Keep your original. The export can only be imported into this same account, not into a new installation.'
            : 'Restore a copy to a separate test system and open the document. Keep your original until you’ve checked it.'}
        </li>
      </ol>
      {desktop ? null : (
        <>
          <Button variant="outline" onClick={() => void check()} disabled={!ready || busy}>
            {busy ? 'Checking…' : 'Check backup status'}
          </Button>
          <p role="status" className="text-sm text-muted-foreground">
            {message || 'Saving to your Hub alone leaves one copy. This check only reads the latest status.'}
          </p>
        </>
      )}
    </section>
  );
}
