import type { DataSource } from 'typeorm';

import { addressKey, wordsOf } from '../datasources/sms_backup_restore';
import { hashItem } from '../staging/identity';

import { str, type CanonicalRecord } from './canonical';

const SMS_BACKUP_RESTORE = 'sms_backup_restore';

/** A text that is stored, or staged, under an id made from its time alone. */
interface SavedText {
  sourceId: string;
  sent: boolean;
  /** Null for a text from before a message kept what its export said. */
  address: string | null;
  text: string | null;
  /** The phone's own number for a picture message: the same in every backup from that phone. */
  phoneId: string | null;
  /** The files of its pictures. Null when it has none, or they were never stored. */
  files: string[] | null;
}

/** The id a text had while it was made from its time alone: `hashItem` of the item without one. */
function idByTime(record: CanonicalRecord): string {
  return hashItem(
    {
      classification: record.eventType ?? undefined,
      content: { filename: str(record.metadata.filename) ?? undefined },
      timestamp: new Date(record.startTime),
    },
    record.sourceSystem,
  );
}

function isSameText(saved: SavedText, { metadata }: CanonicalRecord): boolean {
  const files = metadata.AttachmentFileIds;
  // Two pictures without a word are told apart by their files, where both are known. The
  // same picture can be another file by now (it was deleted, or two copies were stored at
  // once), so the phone's own number for the message goes first.
  const otherPictures =
    (saved.phoneId == null || saved.phoneId !== str(metadata._id)) &&
    Array.isArray(files) &&
    files.length > 0 &&
    saved.files != null &&
    saved.files.length > 0 &&
    !files.some((file) => saved.files?.includes(String(file)));

  return (
    saved.sent === (metadata.Direction === 'sent' || metadata.Direction === 'outbound') &&
    (saved.address == null || addressKey(saved.address) === addressKey(str(metadata.Address))) &&
    wordsOf(saved.text) === wordsOf(str(metadata.Text)) &&
    !otherPictures
  );
}

/**
 * Point the texts of an SMS Backup & Restore push at the rows they already have.
 *
 * A text's id used to be made from its time alone, so of two messages with one time only
 * the first was stored. Its id is made from the sender and the words as well now
 * (`messageId` in the importer), and importing a backup again would store every text a
 * second time. The old id can still be worked out from the staged row. A text that is
 * stored under it keeps it when it is the same message: the same direction, number and
 * words. Any other text of that time was left out by the earlier import, and is stored
 * under its own id.
 *
 * The run's own staged rows are looked at too. An update that arrives while a backup is
 * being read leaves the texts it had staged under their old ids, and the reading that
 * starts again stages them once more.
 */
export async function recognizeSavedTexts(
  dataSource: Pick<DataSource, 'query'>,
  run: { userId: string; runId: string },
  records: readonly CanonicalRecord[],
): Promise<void> {
  const texts = records
    .filter(
      (record) =>
        record.sourceSystem === SMS_BACKUP_RESTORE && record.kind === 'communication.message' && record.dated,
    )
    .map((record) => ({ record, oldId: idByTime(record) }))
    .filter(({ record, oldId }) => record.sourceId !== oldId);

  if (texts.length === 0) {
    return;
  }

  const saved = await dataSource.query<SavedText[]>(
    `SELECT source_id AS "sourceId", direction = 'outbound' AS sent, metadata->>'Address' AS address,
            CASE WHEN metadata->>'Direction' IS NULL THEN content ELSE metadata->>'Text' END AS text,
            metadata->>'_id' AS "phoneId", metadata->'AttachmentFileIds' AS files
       FROM ci.communications
      WHERE user_id = $1::uuid AND source_system = $2 AND source_id = ANY($3::text[])
      UNION ALL
     SELECT content_hash, metadata->>'Direction' IN ('sent', 'outbound'), metadata->>'Address',
            metadata->>'Text', metadata->>'_id', metadata->'AttachmentFileIds'
       FROM ci_import.staged_items
      WHERE run_id = $4::uuid AND data_source = $2 AND content_hash = ANY($3::text[])`,
    [run.userId, SMS_BACKUP_RESTORE, [...new Set(texts.map(({ oldId }) => oldId))], run.runId],
  );

  // One text each. Two can look like the stored one when little is known about it, and
  // then it is the first: the earlier import stored the first one in the file.
  const taken = new Set<string>();

  for (const { record, oldId } of texts) {
    if (!taken.has(oldId) && saved.some((text) => text.sourceId === oldId && isSameText(text, record))) {
      record.sourceId = oldId;
      taken.add(oldId);
    }
  }
}
