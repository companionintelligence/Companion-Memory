import { useCallback, useEffect, useState } from 'react';

import { Badge, Button } from '@ci/shadcn';

import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';

import { DropZone } from '../DropZone';
import { groupImportFiles, isTakeoutExport, splitLooseFiles, takeoutExportOf } from '../groupImportFiles';
import { formatBytes } from '../InboxPanel';
import { leftOutMessage } from '../leftOutMessage';
import { SourceGuide } from '../SourceGuide';
import { useImportApi, type InboxScan, type StagedDrop } from '../useImportApi';
import { zipFilesStore } from '../zipStore';

import { LiveRunList } from './LiveRunList';
import {
  bundleLogoUrl,
  bundleToGuide,
  serviceLogoUrl,
  shortTitle,
  sourceToGuide,
  type ExportEntry,
} from './sources';

/**
 * One dropped file's place in the upload queue. Files upload ONE AT A TIME (a
 * Takeout export is often 50 GB × N parts — parallel uploads would just split
 * the same wire N ways), so at any moment at most one row is `uploading`; the
 * rest are `waiting` behind it or already settled.
 *
 * `uploaded` means the bytes are on the appliance AND the file's unpack+parse
 * run has started — the LiveRun cards below the card carry progress from there.
 * For a part of a Takeout export the run starts when the last part is there.
 */
interface UploadItem {
  readonly name: string;
  readonly sizeBytes: number;
  readonly status: 'waiting' | 'packing' | 'uploading' | 'uploaded' | 'failed';
  readonly loadedBytes: number;
  readonly error?: string;
  /**
   * The File this row will upload — kept so a failed row can be retried
   * without re-dropping. For a packed row (a folder, or loose files packed
   * together) this is the zip, so it is absent until packing succeeds (and a
   * row whose PACKING failed cannot be retried from here; re-drop the files).
   */
  readonly file?: File;
  /** Free-text progress for non-byte phases, e.g. "packing 132 of 400 files". */
  readonly phase?: string;
}

/**
 * The parts of one Takeout export in a drop. Google puts a photo in one part
 * and its date, place, title and people in another, so the parts go into one
 * upload, and one run imports them after the last one has arrived.
 */
interface ExportParts {
  readonly folder: string;
  count: number;
  /** How many of them have not been sent yet. */
  toCome: number;
  failed: boolean;
  /**
   * The upload that holds them. More than one only when the server is older than
   * this app and makes one of every part: each gets a run then, as it used to.
   */
  drops?: readonly StagedDrop[];
}

/**
 * The exports this tab is sending the parts of. Outside the component, because
 * the upload loop goes on when the card is closed, and a card opened meanwhile
 * must not offer to import half of an export.
 */
const onTheWire = new Set<string>();

export interface ExportStepProps {
  entries: readonly ExportEntry[];
  index: number;
  /** Run ids already started per entry key, so revisiting a card keeps its pipelines. */
  runsByEntry: ReadonlyMap<string, readonly string[]>;
  onRunsStarted: (entryKey: string, runIds: readonly string[]) => void;
  onIndex: (index: number) => void;
  onBackToPick: () => void;
  onFinish: () => void;
  /** When false, the host wizard footer carries prev/next (onboarding). */
  showNav?: boolean;
}

/**
 * Step 2: one card per picked service, walked in order.
 *
 * The card is the authored export instructions with the upload INSIDE them —
 * the steps end at "upload it here", and here is where that is. An upload
 * starts an unpack+parse run immediately (one run per archive uploaded, or per
 * Takeout export; a folder, or a set of loose files, is packed into one first),
 * so extraction happens while the person works through their other services; the
 * final Sync step only pushes. The live pipeline renders on the card, and its
 * parse counts are the "your drop landed" feedback.
 */
export function ExportStep({
  entries,
  index,
  runsByEntry,
  onRunsStarted,
  onIndex,
  onBackToPick,
  onFinish,
  showNav = true,
}: ExportStepProps) {
  const api = useImportApi();
  const fmt = useDateTimeFormat();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Files the packed uploads are missing. Not in `error`, which a retry clears: it sends the same zip again. */
  const [leftOut, setLeftOut] = useState<readonly string[]>([]);
  const [uploads, setUploads] = useState<readonly UploadItem[]>([]);
  /** A big drop parked for confirmation — see MANY_FILES_SUGGEST_INBOX. */
  const [pendingFiles, setPendingFiles] = useState<File[] | null>(null);
  /** Fetched when a drop parks, so the suggestion can name the actual folder. */
  const [inboxScan, setInboxScan] = useState<InboxScan | null>(null);
  /** Takeout exports that are on the appliance without a run: a part failed, or the tab was closed too early. */
  const [waiting, setWaiting] = useState<readonly StagedDrop[]>([]);

  const loadWaiting = useCallback(async () => {
    const drops = await api.listUploads().catch(() => []);

    setWaiting(
      drops.filter(
        ({ originalFilename }) => isTakeoutExport(originalFilename) && !onTheWire.has(originalFilename),
      ),
    );
  }, [api]);

  useEffect(() => {
    if (api.ready) {
      void loadWaiting();
    }
  }, [api, loadWaiting]);

  // While files are on the wire, closing or reloading the tab kills the
  // transfer mid-file — hours of a large export, gone silently. The browser's
  // own leave-confirmation is the only thing that can interpose there, so arm
  // it for exactly the busy window. (In-app navigation is safe: the upload
  // loop is a closure and keeps running across wizard steps.)
  useEffect(() => {
    if (!busy) {
      return;
    }

    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };

    window.addEventListener('beforeunload', warn);

    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);

  if (entries.length === 0) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">No services selected yet.</p>
        {/* In host mode the footer's Back already goes to Pick; a second button
            saying the same thing is the duplicate row this refactor removed. */}
        {showNav && <Button onClick={onBackToPick}>← Pick services</Button>}
      </div>
    );
  }

  const clamped = Math.min(index, entries.length - 1);
  const entry = entries[clamped];
  const guide = entry.kind === 'bundle' ? bundleToGuide(entry.bundle) : sourceToGuide(entry.source);
  const startedRuns = runsByEntry.get(entry.key) ?? [];
  const notReady = entry.kind === 'service' && !entry.source.importerReady;

  /**
   * Above this many files in one drop, park the batch and suggest the inbox
   * before uploading. Takeout is the canonical trigger: any file bigger than
   * the chosen part size (a long video) is exported LOOSE beside the zip
   * parts, so a large Photos library arrives as hundreds of bare files, too
   * big together to pack into one archive in the tab, so each would become its
   * own upload and its own run. The inbox imports the whole folder as ONE unit
   * with no HTTP at all. A confirmation, not a wall: fifty legitimate archives
   * is unusual but allowed.
   */
  const MANY_FILES_SUGGEST_INBOX = 50;

  function handleDrop(files: File[]) {
    setLeftOut([]);

    if (files.length > MANY_FILES_SUGGEST_INBOX) {
      setPendingFiles(files);
      // Name the actual folder in the suggestion — the server resolves it
      // (CI_IMPORT_INBOX_DIR, or the shipped default under the compose mount),
      // so hardcoding a path here would be wrong on someone's appliance.
      void api
        .scanInbox()
        .then(setInboxScan)
        .catch(() => setInboxScan(null));

      return;
    }

    void handleFiles(files);
  }

  /** Patch one row of the upload list by index, immutably. */
  function patchUpload(index: number, patch: Partial<UploadItem>) {
    setUploads((current) => current.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  }

  /** Start the run for a finished upload, and hand it to the host. */
  async function startImport(drop: StagedDrop, declaredSources?: readonly string[]) {
    const run = await api.startRun(drop.dropId, {
      // `media` belongs with `parse`, not with the deferred push: it reads
      // the bytes out of the run's scratch tree, and that tree is reclaimed
      // when the run's last stage finishes. Leaving it to the Sync step
      // meant every wizard import — the default view of this page — parsed
      // its photos and then deleted them, producing content rows pointing
      // at files that were never stored.
      label: drop.originalFilename ?? shortTitle(guide.title),
      stages: ['unpack', 'parse', 'media'],
      // What this card stands for — the run records it, and the picker's
      // "imported ✓" trusts declaration over stray recognition.
      declaredSources,
    });

    // Report incrementally — ONLY the run this upload just started, so the
    // live pipeline for part 1 renders while part 2 is still on the wire.
    // The host APPENDS reports; sending the cumulative list here re-added
    // every earlier run per unit (triangular duplication: file 1's run
    // rendered once per remaining file).
    onRunsStarted(entry.key, [run.id]);
  }

  /** Import the parts of an export that are there, without the ones that are not. */
  async function importWaiting(drop: StagedDrop) {
    const { ecosystem } = entry.kind === 'bundle' ? entry.bundle : entry.source;

    setBusy(true);
    setError(null);

    try {
      // It is offered on every card, and only one of Google's stands for it.
      await startImport(drop, ecosystem === 'google' ? entry.importers : undefined);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }

    await loadWaiting();
    setBusy(false);
  }

  async function handleFiles(files: File[]) {
    setBusy(true);
    setError(null);

    // A folder becomes ONE unit: packed into a single zip client-side, then
    // uploaded as one archive — one drop, one run, exactly the unit the inbox
    // uses for a directory. Shipping a tree as per-file uploads is what turned
    // one Takeout folder into 150 runs; shipping it as one multipart request
    // is what hung the tab on a ChatGPT export. Loose files that are not
    // archives (23 photos picked with Choose files) are packed the same way,
    // so they make one run rather than 23; loose archives stay one unit each
    // (see splitLooseFiles), with per-file byte progress, and the parts of one
    // Takeout export share a run.
    interface UploadUnit {
      name: string;
      sizeBytes: number;
      /** The files this unit still needs packing into a zip, if any. */
      pack: File[] | null;
      file: File | undefined;
      /** Loose files packed together: names the zip by how many it holds, not after its first file. */
      looseName?: (count: number) => string;
      /** The export this unit is a part of, if it is one. */
      parts?: ExportParts;
    }

    const units: UploadUnit[] = groupImportFiles(files).flatMap((batch): UploadUnit[] => {
      if (batch.kind === 'directory') {
        return [
          {
            name: `${batch.name}.zip`,
            sizeBytes: batch.files.reduce((sum, file) => sum + file.size, 0),
            pack: batch.files,
            file: undefined,
          },
        ];
      }

      const { pack, single } = splitLooseFiles(batch.files);
      // A slash in the card title ("Twitter / X") would reach the server as a
      // path: the upload parser keeps only what follows the last one. The
      // run's label read " X (3 files).zip".
      const packTitle = shortTitle(guide.title).replace(/\s*[/\\]+\s*/g, ' - ');
      const looseName = (count: number) => `${packTitle} (${count} ${count === 1 ? 'file' : 'files'}).zip`;

      return [
        ...(pack.length > 0
          ? [
              {
                name: looseName(pack.length),
                sizeBytes: pack.reduce((sum, file) => sum + file.size, 0),
                pack,
                file: undefined,
                looseName,
              },
            ]
          : []),
        ...single.map((file) => ({ name: file.name, sizeBytes: file.size, pack: null, file })),
      ];
    });

    const exports = new Map<string, ExportParts>();

    for (const unit of units) {
      const folder = unit.pack == null ? takeoutExportOf(unit.name) : null;

      if (folder != null) {
        unit.parts = exports.get(folder) ?? { folder, count: 0, toCome: 0, failed: false };
        unit.parts.count += 1;
        unit.parts.toCome += 1;
        exports.set(folder, unit.parts);
        onTheWire.add(folder);
      }
    }

    setUploads(
      units.map((unit) => ({
        name: unit.name,
        sizeBytes: unit.sizeBytes,
        status: 'waiting' as const,
        loadedBytes: 0,
        file: unit.file,
      })),
    );

    // One at a time: a Takeout export is often dozens of multi-GB parts, and
    // sequential uploads keep progress attributable to one visible row (and
    // the wire undivided). Each finished unit starts its unpack+parse run
    // IMMEDIATELY, so extraction of part 1 overlaps the upload of part 2 —
    // and a unit that fails costs only itself; the rest keep going. Only the
    // parts of a Takeout export wait for each other.
    let landed = false;

    for (const [index, unit] of units.entries()) {
      let file = unit.file;

      if (unit.pack != null) {
        const unreadable: string[] = [];

        patchUpload(index, { status: 'packing', phase: `packing 0 of ${unit.pack.length} files` });

        try {
          file = await zipFilesStore(
            unit.pack,
            (done, total) => {
              patchUpload(index, { phase: `packing ${done} of ${total} files` });
            },
            { onUnreadable: (path) => unreadable.push(path) },
          );

          if (unit.looseName != null) {
            const name = unit.looseName(unit.pack.length - unreadable.length);

            file = new File([file], name, { type: 'application/zip' });
            patchUpload(index, { name });
          }

          patchUpload(index, { sizeBytes: file.size, file, phase: undefined });

          // Said here and not after the last upload, which can be hours away.
          setLeftOut((current) => [...current, ...unreadable]);
        } catch (err: unknown) {
          patchUpload(index, {
            status: 'failed',
            phase: undefined,
            error: err instanceof Error ? err.message : String(err),
          });

          continue;
        }
      }

      if (file == null) {
        continue;
      }

      const toSend = file;
      const { parts } = unit;

      patchUpload(index, { status: 'uploading' });

      // XHR progress events arrive many times a second for hours on a big
      // file; re-render only when the visible number would change.
      let lastShownPercent = -1;

      try {
        let into: { folder: string; dropId?: string } | undefined;

        if (parts != null) {
          parts.toCome -= 1;
          // Parts from an earlier drop can be there already, waiting for this one.
          parts.drops ??= (await api.listUploads()).filter(
            ({ originalFilename }) => originalFilename === parts.folder,
          );

          if (parts.count > 1 || parts.drops.length > 0) {
            into = { folder: parts.folder, dropId: parts.drops[0]?.dropId };
          }
        }

        const drop = await api.uploadFile(
          toSend,
          (loadedBytes, totalBytes) => {
            const percent = Math.floor((loadedBytes / Math.max(totalBytes, 1)) * 100);

            if (percent !== lastShownPercent) {
              lastShownPercent = percent;
              patchUpload(index, { loadedBytes });
            }
          },
          into,
        );

        let ready: readonly StagedDrop[] = [drop];

        if (parts != null && into != null) {
          parts.drops = [...(parts.drops ?? []).filter(({ dropId }) => dropId !== drop.dropId), drop];
          // Without a failed part, photos would lose their details. It can be
          // retried, or the person decides to import without it.
          ready = parts.toCome === 0 && !parts.failed ? parts.drops : [];
          landed = true;
        }

        for (const each of ready) {
          await startImport(each, entry.importers);
        }

        landed = true;
        patchUpload(index, { status: 'uploaded', loadedBytes: toSend.size });
      } catch (err: unknown) {
        if (parts != null) {
          parts.failed = true;
        }

        patchUpload(index, {
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (!landed && files.length > 0) {
      setError('Nothing was uploaded');
    }

    if (exports.size > 0) {
      for (const folder of exports.keys()) {
        onTheWire.delete(folder);
      }

      await loadWaiting();
    }

    setBusy(false);
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 text-sm text-muted-foreground">
        <span className="whitespace-nowrap">
          {entry.kind === 'bundle' ? 'Bundle' : 'Service'} {clamped + 1} of {entries.length}
        </span>
        <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
          <span
            className="block h-full rounded-full bg-primary transition-all"
            style={{ width: `${((clamped + 1) / entries.length) * 100}%` }}
          />
        </span>
      </div>

      <SourceGuide
        guide={guide}
        logo={entry.kind === 'bundle' ? bundleLogoUrl(entry.bundle) : serviceLogoUrl(entry.source.id)}
        badges={
          startedRuns.length > 0 ? (
            <Badge variant="outline" className="border-primary text-primary">
              upload started ✓
            </Badge>
          ) : null
        }
      >
        {notReady ? (
          <p className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
            This importer is not finished yet — the export instructions above still work, and an archive
            uploaded once it ships will import without re-exporting.
          </p>
        ) : (
          <DropZone
            compact
            label={`Drop your ${shortTitle(guide.title)} export here`}
            hint={
              entry.kind === 'bundle'
                ? 'Drop the whole export — every product inside it gets imported.'
                : 'It uploads straight to this appliance and starts processing below.'
            }
            disabled={busy || !api.ready}
            onFiles={handleDrop}
          />
        )}

        {pendingFiles != null && (
          <div className="space-y-2 rounded-md border border-amber-500/50 bg-amber-500/5 p-3 text-sm">
            <p className="font-medium">
              That drop is {pendingFiles.length} separate files — the import inbox handles big folders better.
            </p>
            <p className="text-muted-foreground">
              Uploading this many files through the browser is slow. Instead, copy the whole folder into the
              import inbox directory
              {/* The scan is fetched when the drop parks — render the path only
                  once it has arrived AND the folder is real; a null deref here
                  took the whole card down. */}
              {inboxScan?.available === true && (
                <>
                  {' '}
                  (<code className="rounded bg-muted px-1 py-0.5">{inboxScan.displayDir}</code>)
                </>
              )}{' '}
              and import it from the Inbox panel as a single unit — no upload needed.
            </p>
            {inboxScan != null && !inboxScan.available && (
              <p className="text-muted-foreground">
                Heads up: the inbox folder isn&apos;t reachable on this appliance right now
                {inboxScan.reason != null ? ` — ${inboxScan.reason}` : ''}. Uploading here still works.
              </p>
            )}
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  const files = pendingFiles;

                  setPendingFiles(null);
                  void handleFiles(files);
                }}
              >
                Upload {pendingFiles.length} files anyway
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setPendingFiles(null)}>
                Cancel
              </Button>
            </div>
          </div>
        )}

        {uploads.length > 0 && <UploadList items={uploads} />}
        {!busy &&
          waiting.map((drop) => (
            <div key={drop.dropId} className="space-y-2 rounded-md border border-amber-500/50 p-3 text-sm">
              <p>
                Parts of your Google export {drop.originalFilename} are uploaded, but not imported yet. If one
                is missing, upload it here first, so that they are imported together.
                {drop.expiresAt == null ? '' : ` They are kept until ${fmt.dateTime(drop.expiresAt)}.`}
              </p>
              <Button variant="outline" size="sm" onClick={() => void importWaiting(drop)}>
                Import what is there
              </Button>
            </div>
          ))}
        {!busy && uploads.some((item) => item.status === 'failed' && item.file != null) && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              // The retried batch becomes the new list — the settled rows above
              // it already said what landed; what matters now is the remainder.
              // Rows without a File (a folder whose PACKING failed) are not
              // retryable from here and need a re-drop.
              void handleFiles(
                uploads.flatMap((item) => (item.status === 'failed' && item.file != null ? [item.file] : [])),
              );
            }}
          >
            Retry {uploads.filter((item) => item.status === 'failed' && item.file != null).length} failed
            upload
            {uploads.filter((item) => item.status === 'failed' && item.file != null).length === 1 ? '' : 's'}
          </Button>
        )}
        {leftOut.length > 0 && <p className="text-sm text-destructive">{leftOutMessage(leftOut)}</p>}
        {error != null && <p className="text-sm text-destructive">{error}</p>}
      </SourceGuide>

      <LiveRunList runIds={startedRuns} />

      {showNav && (
        <div className="flex items-center justify-between gap-2">
          <Button variant="outline" onClick={() => (clamped === 0 ? onBackToPick() : onIndex(clamped - 1))}>
            ← {clamped === 0 ? 'Services' : 'Previous'}
          </Button>

          {clamped < entries.length - 1 ? (
            <Button onClick={() => onIndex(clamped + 1)}>Next →</Button>
          ) : (
            <Button onClick={onFinish}>Finish → Sync</Button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The upload queue, one row per dropped file: done ✓, the file currently on
 * the wire with its live percentage, and everything still waiting its turn.
 *
 * This replaced a bare "Uploading…" line, which for a several-hundred-GB
 * Takeout read as a hang: nothing on screen moved for hours, and there was no
 * way to tell part 3-of-12 from part 11-of-12. The overall byte bar is the
 * at-a-glance answer; the per-file rows say exactly what has landed and what
 * has not, which is also what makes a mid-batch failure legible — the failed
 * part is named, everything after it keeps uploading, and only that file needs
 * re-dropping.
 */
function UploadList({ items }: { items: readonly UploadItem[] }) {
  const exports = items.flatMap((item) => takeoutExportOf(item.name) ?? []);
  const totalBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);
  const loadedBytes = items.reduce(
    (sum, item) => sum + (item.status === 'uploaded' ? item.sizeBytes : item.loadedBytes),
    0,
  );
  const settled = items.filter((item) => item.status === 'uploaded' || item.status === 'failed').length;
  const failedCount = items.filter((item) => item.status === 'failed').length;
  const allSettled = settled === items.length;

  return (
    <div className="space-y-2 rounded-md border p-3">
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="font-medium">
          {allSettled
            ? failedCount > 0
              ? `Uploaded ${items.length - failedCount} of ${items.length} files (${failedCount} failed)`
              : items.length === 1
                ? 'File uploaded'
                : `All ${items.length} files uploaded`
            : `Uploading file ${Math.min(settled + 1, items.length)} of ${items.length}…`}
        </span>
        <span className="whitespace-nowrap text-muted-foreground">
          {formatBytes(loadedBytes)} of {formatBytes(totalBytes)}
        </span>
      </div>

      <span className="block h-1.5 overflow-hidden rounded-full bg-muted">
        <span
          className="block h-full rounded-full bg-primary transition-all"
          style={{ width: `${totalBytes > 0 ? (loadedBytes / totalBytes) * 100 : 0}%` }}
        />
      </span>

      {!allSettled && (
        <p className="text-xs text-muted-foreground">
          Keep this tab open until every file has uploaded — closing it or reloading cancels the file
          currently transferring. (Moving around inside the app is fine.)
        </p>
      )}

      {!allSettled && new Set(exports).size < exports.length && (
        <p className="text-xs text-muted-foreground">
          The parts of a Google export are imported together, after the last one has uploaded.
        </p>
      )}

      <ul className="max-h-48 space-y-1 overflow-y-auto text-sm">
        {items.map((item, index) => (
          <li key={`${item.name}-${index}`} className="flex items-center justify-between gap-3">
            <span className="min-w-0 flex-1 truncate" title={item.name}>
              {item.name}
            </span>
            {item.status === 'waiting' && (
              <span className="whitespace-nowrap text-muted-foreground">waiting</span>
            )}
            {item.status === 'packing' && (
              <span className="whitespace-nowrap text-primary">{item.phase ?? 'packing…'}</span>
            )}
            {item.status === 'uploading' && (
              <span className="whitespace-nowrap tabular-nums text-primary">
                {Math.floor((item.loadedBytes / Math.max(item.sizeBytes, 1)) * 100)}% ·{' '}
                {formatBytes(item.loadedBytes)}
              </span>
            )}
            {item.status === 'uploaded' && <span className="whitespace-nowrap text-primary">uploaded ✓</span>}
            {item.status === 'failed' && (
              <span
                className="max-w-[50%] truncate whitespace-nowrap text-destructive"
                title={item.error ?? 'failed'}
              >
                failed{item.error != null ? ` — ${item.error}` : ''}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
