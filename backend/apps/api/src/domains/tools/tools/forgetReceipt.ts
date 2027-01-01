import type { PurgedFiles, WrappedFilesPurged } from '@ci/domains/memory';

export interface WrappedStep {
  files: WrappedFilesPurged;
  heldBy: string;
  /** Content can commit the rows and defer the actual object delete to a sweep. */
  queuedObjects: number;
}

type Mode = 'archive' | 'archive_and_delete';
type Outcome = 'preview' | 'applied' | 'partial';

interface Targets {
  entityIds: string[];
  relationshipIds: string[];
  unmatched: number;
}

const unique = (ids: string[]): string[] => [...new Set(ids)];

/**
 * Evidence for one call only. Populate it from owner-scoped snapshots and the
 * purge services' committed results. Never copy reasons, names, object keys,
 * identifier values, the IDs of other file users or unmatched requests here.
 */
export class ForgetEvidence {
  readonly wrapped: WrappedStep[] = [];

  direct?: PurgedFiles;

  previewFiles?: { originalFileIds: string[]; derivedFileIds: string[]; sharedFileIds: string[] };

  identifierDigests = 0;

  messageSources = 0;

  messageAttachmentContentIds: string[] = [];

  eventContentCount = 0;

  peopleRemoved = 0;

  constructor(
    readonly mode: Mode,
    readonly targets: Targets,
  ) {}

  receipt(outcome: Outcome, affected: string[] = [], bytesOnly: string[] = []) {
    const applied = outcome === 'applied';
    const deleting = this.mode === 'archive_and_delete';
    const entities = applied ? this.targets.entityIds : affected;
    const relationships = applied ? this.targets.relationshipIds : [];
    const gone = new Set([
      ...this.wrapped.flatMap(({ files }) => files.fileIds),
      ...(this.direct?.fileIds ?? []),
    ]);
    const shared = unique(this.wrapped.flatMap(({ files }) => files.kept.map((file) => file.fileId))).filter(
      (id) => !gone.has(id),
    );
    const originals = new Set(this.wrapped.flatMap(({ files }) => files.wrappedFileIds));
    const copies = new Set([
      ...this.wrapped.flatMap(({ files }) => files.fileIds.filter((id) => !originals.has(id))),
      ...(this.direct?.copyFileIds ?? []),
    ]);
    const storedObjects = this.wrapped.reduce(
      (count, { files, queuedObjects }) => count + Math.max(0, files.deletedObjects - queuedObjects),
      this.direct?.deletedObjects ?? 0,
    );

    return {
      version: 1,
      scope: 'owner_live_memory',
      observedAt: new Date().toISOString(),
      mode: this.mode,
      outcome: applied && !entities.length && !relationships.length ? 'no_match' : outcome,
      targets: this.targets,
      ...(this.previewFiles ? { previewFiles: this.previewFiles } : {}),
      removed: {
        entityIds: deleting ? entities : [],
        relationshipIds: deleting ? relationships : [],
        originalFileIds: [...gone].filter((id) => !copies.has(id)),
        derivedFileIds: [...copies],
        messageAttachmentContentIds: this.messageAttachmentContentIds,
        eventContentCount: this.eventContentCount,
        storedObjects,
      },
      retained: {
        archivedEntityIds: deleting ? [] : entities,
        archivedRelationshipIds: deleting ? [] : relationships,
        restorableEventIds: !deleting && applied ? affected : [],
        sharedFileIds: shared,
        wrappingContentIds: this.direct?.wrappingContentIds ?? [],
        sharedObjectDeleteSkips: this.wrapped.reduce(
          (count, { files }) => count + files.keptObjects,
          this.direct?.keptObjects ?? 0,
        ),
        personMessagesAndEventsMayRemain: this.peopleRemoved > 0,
      },
      suppression: {
        identifierDigests: this.identifierDigests,
        messageSourceDigests: this.messageSources,
        scope:
          'Person identifiers and exact message source IDs are separate. A changed or missing source ID can reappear.',
      },
      pending: {
        storedObjectsDeletedFor: bytesOnly,
        objectDeletesUnverified: this.wrapped.reduce((count, step) => count + step.queuedObjects, 0),
        derivedRecords: 'not_independently_verified',
        unresolvedRelationshipIds: outcome === 'partial' ? this.targets.relationshipIds : [],
        unresolvedEntityIds:
          outcome === 'partial' ? this.targets.entityIds.filter((id) => !entities.includes(id)) : [],
      },
      outsideControl: {
        sourceReimport: 'possible',
        historicalBackups: 'may_remain',
        backupExpiry: 'unknown',
        priorCheckpoints: 'not_verified',
        cachesAndExports: 'not_verified',
        rawCapturesAndIndependentAttachments: 'not_verified',
      },
      notice: [
        ...(outcome === 'preview'
          ? [
              'Preview only. Nothing has changed. File estimates cover direct links. Sharing and nested attachments are checked again on deletion.',
            ]
          : []),
        ...(deleting
          ? [
              'Deleting originals can remove unused attachments and generated copies. Shared files can remain.',
            ]
          : ['Archiving retains records. Events in the trash are recoverable.']),
        'Sources can reimport data. Separate captures, attachments, older backups, models, caches and exports may retain copies. Backup expiry is unknown.',
        'Older backups cannot contain later revocations. Keep a separate protected record and reapply revocations offline before reconnecting agents or sources.',
      ].join(' '),
    };
  }
}

export type ForgetReceipt = ReturnType<ForgetEvidence['receipt']>;
