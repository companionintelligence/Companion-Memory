import type { UserServiceContext } from '@ci/common/context';
import type { CommunicationService, ContentService } from '@ci/domains/memory';

import type { StagedItem } from '../entities/StagedItemEntity';

import { SOURCE_TYPE, toCanonical } from './canonical';
import {
  isFacebookMessengerRecord,
  toCommunicationInput,
  toContentInput,
  toFacebookMessengerCommunicationInput,
} from './inputs';

/*
 * Files that were stored after their record was saved.
 *
 * The push writes a record once, with the files stored by then. When a file
 * could not be stored in time and a later attempt stores it, the record has to
 * be given the file, or it sits in the store with nothing showing it.
 */

/**
 * Put a photo, video or other file on the content record saved without it.
 *
 * The record is found by the key it was saved under. A record that has its file
 * is keyed on the file's bytes ({@link toContentInput}), so this one moves onto
 * that key too, or the next import of the file would save it a second time. If
 * another record already has that key, this one keeps its own and only gets the
 * file.
 *
 * A record that has a file already, or that was deleted since, is left alone.
 */
export async function putFileOnSavedRecord(
  contents: Pick<ContentService, 'findBySource' | 'update'>,
  ctx: UserServiceContext,
  row: StagedItem,
  file: { id: string; hash?: string | null },
): Promise<void> {
  const { FileId: _fileId, FileSha256: _sha256, ...metadata } = row.metadata ?? {};
  const { source_system: system, source_id: sourceId } = toContentInput(toCanonical({ ...row, metadata }));

  if (system == null || sourceId == null) {
    return;
  }

  const saved = await contents.findBySource(ctx, {
    source_type: SOURCE_TYPE,
    source_system: system,
    source_id: sourceId,
  });

  if (saved == null || saved.externalIdKind === 'file') {
    return;
  }

  const withFile = toContentInput(
    toCanonical({
      ...row,
      metadata: { ...metadata, FileId: file.id, ...(file.hash ? { FileSha256: file.hash } : {}) },
    }),
  );
  const link = { external_id: withFile.external_id, external_id_kind: withFile.external_id_kind };

  try {
    await contents.update(ctx, saved.id, {
      ...link,
      source_system: withFile.source_system,
      source_id: withFile.source_id,
    });
  } catch {
    await contents.update(ctx, saved.id, link);
  }
}

/**
 * Put the attachments `row.metadata` names on the message saved without them.
 *
 * Added to what the message has: a mail connection may have saved the same
 * message, with attachments of its own.
 */
export async function putAttachmentsOnSavedMessage(
  communications: Pick<CommunicationService, 'findBySource' | 'update'>,
  ctx: UserServiceContext,
  row: StagedItem,
): Promise<void> {
  const record = toCanonical(row);
  // Only the key and the attachments are read, so who "self" is does not matter.
  const input = isFacebookMessengerRecord(record)
    ? toFacebookMessengerCommunicationInput(record, () => false)
    : toCommunicationInput(record);

  if (input.source_system == null || input.source_id == null) {
    return;
  }

  const saved = await communications.findBySource(ctx, {
    source_system: input.source_system,
    source_id: input.source_id,
  });

  if (saved == null) {
    return;
  }

  const has = saved.attachments ?? [];
  const known = new Set(has.map(attachmentKey));
  const late = (input.attachments ?? []).filter((attachment) => !known.has(attachmentKey(attachment)));

  if (late.length > 0) {
    await communications.update(ctx, saved.id, { attachments: [...has, ...late] });
  }
}

/** An attachment is a `{ type, id }` reference to a file or a content record. */
function attachmentKey(attachment: unknown): string {
  const { type, id } = (attachment ?? {}) as { type?: unknown; id?: unknown };

  return `${String(type)}:${String(id)}`;
}
