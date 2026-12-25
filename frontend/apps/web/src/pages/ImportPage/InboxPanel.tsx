import { useCallback, useEffect, useState } from 'react';

import { DECIMAL_UNITS, formatBytes as formatSharedBytes } from '@ci/common';
import { Alert, Button, Card } from '@ci/shadcn';
import { FileArchive, Folder, Inbox, Loader2, RefreshCcw } from '@ci/shadcn/icons';

import { takeoutExportOf } from './groupImportFiles';
import { ServiceBadges } from './ServiceBadges';
import { useImportApi, type InboxScan, type InboxUnit, type InboxUnitResult } from './useImportApi';

/**
 * The inbox folder: batch import without the per-archive drag-and-drop.
 *
 * A user moves export archives — or whole unzipped export folders — into the
 * appliance's inbox mount, and this panel lists what the scan recognizes and
 * starts one run per unit. The folder is consume-and-delete territory: every
 * unit is a copy the importer owns, removed as its run consumes it. That
 * contract is stated ON the Import All confirm, because "importing deleted my
 * files" must never be a surprise, even when it is the designed behavior.
 *
 * Started runs live on the History tab like every other run; this panel only
 * reports per-unit start results inline (a unit that was already claimed is a
 * row-level note, not a batch failure).
 */
export function InboxPanel() {
  const api = useImportApi();
  const [scan, setScan] = useState<InboxScan | null>(null);
  const [results, setResults] = useState<ReadonlyMap<string, RowResult>>(new Map());
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!api.ready) {
      return;
    }

    setScanning(true);

    try {
      const next = await api.scanInbox();

      setScan(next);

      if (next != null) {
        setResults((current) => forgetEndedRuns(current, next));
      }

      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const startUnits = useCallback(
    async (units?: readonly string[]) => {
      setBusy(true);

      try {
        const { results: batch } = await api.importInbox(units);

        setResults((current) => {
          const next = new Map(current);

          for (const result of batch) {
            next.set(result.unit, result);
          }

          return next;
        });
        // Consumed units leave the folder as their runs pick them up; a
        // refresh keeps the list honest without waiting for the user to ask.
        await refresh();
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [api, refresh],
  );

  const handleImportAll = useCallback(async () => {
    // `claimed`, not `activeRunId`: the inbox is one folder shared by every
    // account, so a unit another user's run already holds is unavailable here
    // too — and their run id is deliberately not exposed to this client.
    const pending = scan?.units.filter((unit) => !unit.claimed) ?? [];

    if (pending.length === 0) {
      return;
    }

    const partial = pending.filter((unit) => unit.partlyUnreadable).length;
    const partialWarning =
      partial === 0
        ? ''
        : `${partial} item${partial === 1 ? ' holds' : 's hold'} something the server can't read. ` +
          'That part will not be imported.\n\n';

    const confirmed = window.confirm(
      `Import ${pending.length} item${pending.length === 1 ? '' : 's'} from the inbox?\n\n` +
        partialWarning +
        'Inbox contents are copies the importer owns: each item is removed from the folder ' +
        'as its import consumes it. Keep your original exports elsewhere.',
    );

    if (confirmed) {
      await startUnits();
    }
  }, [scan, startUnits]);

  if (scan == null) {
    if (error != null) {
      return (
        <Alert variant="destructive">
          <Alert.Description>{error}</Alert.Description>
        </Alert>
      );
    }

    // A first scan over a full inbox takes real seconds; silence here reads
    // as a frozen page.
    return (
      <div className="text-muted-foreground flex items-center gap-2 p-4 text-sm">
        <Loader2 aria-hidden className="size-4 animate-spin" />
        Scanning the inbox folder…
      </div>
    );
  }

  if (!scan.available) {
    return (
      <Alert>
        <Alert.Description>
          The inbox folder is not available on this appliance
          {scan.reason ? ` — ${scan.reason}` : '.'}
        </Alert.Description>
      </Alert>
    );
  }

  // Both absent from a server older than this screen.
  const unreadable = scan.unreadable ?? [];
  const unmovable = scan.unmovable ?? [];
  const byImport = new Map<string, string[]>();

  for (const unit of scan.units) {
    if (!unit.claimed) {
      byImport.set(importOf(unit), [...(byImport.get(importOf(unit)) ?? []), unit.path]);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-lg font-medium">Inbox folder</h2>
          <p className="text-muted-foreground text-sm">
            Move export archives — or whole unzipped export folders — into{' '}
            <code className="text-xs">{scan.displayDir}</code> and import them all at once. Everything here is
            treated as a copy; each item is removed from the folder as its import consumes it.
          </p>
        </div>

        <div className="flex shrink-0 gap-2">
          <Button variant="outline" size="sm" onClick={() => void refresh()} disabled={busy || scanning}>
            <RefreshCcw aria-hidden className={scanning ? 'mr-1 size-4 animate-spin' : 'mr-1 size-4'} />
            {scanning ? 'Scanning…' : 'Rescan'}
          </Button>
          <Button
            size="sm"
            onClick={() => void handleImportAll()}
            disabled={busy || scan.units.every((unit) => unit.claimed)}
          >
            Import all
          </Button>
        </div>
      </div>

      {error == null ? null : (
        <Alert variant="destructive">
          <Alert.Description>{error}</Alert.Description>
        </Alert>
      )}

      {scan.truncated ? (
        <Alert>
          {/* Bare text lands in the grid's zero-width icon column and wraps
              per word; alert content always goes through Description. */}
          <Alert.Description>
            The inbox holds more than this scan lists. Import what is shown, then rescan for the rest.
          </Alert.Description>
        </Alert>
      ) : null}

      {scan.recognitionPartial ? (
        <Alert>
          <Alert.Description>
            Every item is listed, but some have not been identified yet — rescan to finish identifying them.
            Importing now still works.
          </Alert.Description>
        </Alert>
      ) : null}

      {unreadable.length === 0 ? null : (
        <Alert variant="destructive">
          <Alert.Title>Some of the inbox could not be read</Alert.Title>
          <Alert.Description>
            <p>
              What the server cannot read is left out of the list, the sizes and any import. It needs
              permission to read and move these: check their owner and permissions, then rescan.
            </p>
            <PathReasons entries={unreadable} />
            {scan.unreadableTruncated ? <p>There are more than are listed here.</p> : null}
          </Alert.Description>
        </Alert>
      )}

      {unmovable.length === 0 ? null : (
        <Alert variant="destructive">
          <Alert.Title>Some of the inbox cannot be imported</Alert.Title>
          <Alert.Description>
            <p>
              An import moves each item out of the inbox, and the server cannot move these, so they are not
              offered. Check their owner and permissions, then rescan.
            </p>
            <PathReasons entries={unmovable} />
          </Alert.Description>
        </Alert>
      )}

      {scan.units.length === 0 ? (
        <Card className="text-muted-foreground flex flex-col items-center gap-2 p-8 text-sm">
          <Inbox aria-hidden className="size-8" />
          <p>
            {unreadable.length === 0 && unmovable.length === 0
              ? 'The inbox is empty. Anything you move into the folder shows up here.'
              : 'Nothing in the inbox can be imported yet.'}
          </p>
        </Card>
      ) : (
        <ul className="flex flex-col gap-2">
          {scan.units.map((unit) => {
            const result = results.get(unit.path);
            const importedWith = byImport.get(importOf(unit)) ?? [];

            return (
              <li key={unit.path}>
                <Card className="flex flex-col gap-1 p-3">
                  <div className="flex flex-row items-center gap-3">
                    {unit.kind === 'directory' ? (
                      <Folder aria-hidden className="text-muted-foreground size-5 shrink-0" />
                    ) : (
                      <FileArchive aria-hidden className="text-muted-foreground size-5 shrink-0" />
                    )}

                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{unit.path}</p>
                      <p className="text-muted-foreground text-xs">
                        {formatBytes(unit.sizeBytes)}
                        {unit.kind === 'directory' ? ` · ${unit.fileCount} files` : ''}
                      </p>
                      {importedWith.length > 1 && !unit.claimed ? (
                        <p className="text-muted-foreground text-xs">
                          Imported together with the other parts of this export.
                        </p>
                      ) : null}
                      {result?.error == null ? null : (
                        <p className="text-destructive text-xs">{result.error}</p>
                      )}
                      {result?.ended === true && !unit.claimed ? (
                        <p className="text-muted-foreground text-xs">
                          Its last import has ended. See History for how it went.
                        </p>
                      ) : null}
                    </div>

                    {/* Titles, not raw importer names — and when recognition saw
                        nothing (it cannot look inside an archive), the folder's
                        declared services still say what this will import as. */}
                    <ServiceBadges
                      services={
                        unit.recognized.length > 0
                          ? unit.recognized.map((recognition) => recognition.title)
                          : unit.declared
                      }
                    />

                    {unit.claimed || result?.runId != null ? (
                      <span className="text-muted-foreground shrink-0 text-xs">
                        {unit.activeRunId != null || result?.runId != null
                          ? 'Importing — see History'
                          : 'Importing on this appliance'}
                      </span>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        disabled={busy}
                        onClick={() => void startUnits(importedWith)}
                      >
                        Import
                      </Button>
                    )}
                  </div>

                  {/* Its own line: beside the chips it is squeezed to a word a row on a phone. */}
                  {unit.partlyUnreadable ? (
                    <p className="text-destructive pl-8 text-xs">
                      The server can't read part of this folder.
                    </p>
                  ) : null}
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** A unit's start result, or a note that the run it started has ended. */
type RowResult = InboxUnitResult & { readonly ended?: boolean };

/**
 * Forget the runs this page started whose units the scan shows back in the
 * inbox and unclaimed. Such a run is over: it failed or was cancelled before
 * it took the unit (one that took it would have it consumed or still held).
 * Left as they were, their rows would say "Importing" with no Import button
 * until the page was reloaded.
 */
function forgetEndedRuns(
  results: ReadonlyMap<string, RowResult>,
  scan: InboxScan,
): ReadonlyMap<string, RowResult> {
  const free = new Set(scan.units.filter((unit) => !unit.claimed).map((unit) => unit.path));
  const ended = [...results.values()].filter((result) => result.runId != null && free.has(result.unit));

  if (ended.length === 0) {
    return results;
  }

  const next = new Map(results);

  for (const result of ended) {
    next.set(result.unit, { unit: result.unit, ended: true });
  }

  return next;
}

/**
 * The path a unit is imported as. All parts of one Takeout export in a folder
 * have the same one, because the server puts them together: the details of a
 * photo can be in another part than the photo.
 */
function importOf(unit: InboxUnit): string {
  const name = unit.path.slice(unit.path.lastIndexOf('/') + 1);
  const folder = unit.kind === 'file' ? takeoutExportOf(name) : null;

  return folder == null ? unit.path : `${unit.path.slice(0, -name.length)}${folder}`;
}

/** Paths in the inbox the server has a problem with, each with why. */
function PathReasons({
  entries,
}: {
  entries: readonly { readonly path: string; readonly reason: string }[];
}) {
  return (
    <ul className="w-full list-disc pl-4">
      {entries.map((entry) => (
        <li key={entry.path}>
          <code className="text-xs break-all">{entry.path}</code>: {entry.reason}
        </li>
      ))}
    </ul>
  );
}

/** "1.4 GB" — decimal units, coarse, like every other number on this page. */
export function formatBytes(bytes: number): string {
  return formatSharedBytes(bytes, { base: 1000, units: DECIMAL_UNITS.slice(0, 4) });
}
