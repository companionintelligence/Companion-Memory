import { createHash } from 'node:crypto';

import type { EntityManager } from 'typeorm';

type Identity = { sourceSystem?: string | null; sourceId?: string | null };

// The same owner, system and ID that deduplicate an existing message. The
// pipeline (source_type), local row ID, label, body and attachments are not
// part of this identity. Never guess one for a message with an incomplete key.
function digest(owner: string, { sourceSystem, sourceId }: Identity): string | null {
  if (!sourceSystem?.trim() || !sourceId?.trim()) {
    return null;
  }

  return createHash('sha256')
    .update(JSON.stringify([owner.toLowerCase(), sourceSystem, sourceId]))
    .digest('hex');
}

// A plain existence check followed by an upsert loses a concurrent forget.
// Ingest transactions share this lock. A purge takes it exclusively before
// locking message rows so the next ingest sees the committed revocations.
export async function lockMessagePurge(manager: EntityManager, userId: string): Promise<void> {
  await manager.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('ci.forgotten-messages:' || $1::uuid::text, 0))",
    [userId],
  );
}

export async function rememberMessageSources(
  manager: EntityManager,
  userId: string,
  rows: Identity[],
): Promise<number> {
  const keys = [...new Set(rows.map((row) => digest(userId, row)).filter((key): key is string => !!key))];
  if (keys.length) {
    await manager.query(
      `INSERT INTO ci.forgotten_communication_sources (owner_user_id, source_digest)
       SELECT $1, key FROM unnest($2::text[]) AS key ON CONFLICT DO NOTHING`,
      [userId, keys],
    );
  }

  return keys.length;
}

export async function forgottenMessageRows(
  manager: EntityManager,
  userId: string,
  rows: Identity[],
): Promise<Set<number>> {
  const keys = rows.map((row) => digest(userId, row));
  const requested = [...new Set(keys.filter((key): key is string => !!key))];
  if (requested.length === 0) {
    return new Set();
  }

  await manager.query(
    "SELECT pg_advisory_xact_lock_shared(hashtextextended('ci.forgotten-messages:' || $1::uuid::text, 0))",
    [userId],
  );
  const found: Array<{ source_digest: string }> = await manager.query(
    `SELECT source_digest FROM ci.forgotten_communication_sources
      WHERE owner_user_id = $1 AND source_digest = ANY($2::text[])`,
    [userId, requested],
  );
  const revoked = new Set(found.map((row) => row.source_digest));

  return new Set(keys.flatMap((key, index) => (key && revoked.has(key) ? [index] : [])));
}
