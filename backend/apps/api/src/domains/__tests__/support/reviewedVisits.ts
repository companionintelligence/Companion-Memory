import type { DataSource } from 'typeorm';

/** The same opaque IDs can occur in multiple accounts. One live record and
 * one permanent withdrawal let both the archive and erasure tests check that. */
export async function seedReviewedVisits(db: DataSource, userId: string) {
  const visit = (visitId: string) => {
    const observedAt = '2026-01-01T00:00:00.000Z';
    const snapshot = {
      visitId,
      observedAt,
      revision: 2,
      placeId: '3'.repeat(32),
      placeName: 'Private test flat',
      roomId: '4'.repeat(32),
      roomName: 'Studio',
      aligned: false,
      frameId: null,
      objects: [],
    };

    return { user_id: userId, visit_id: visitId, revision: 2, observed_at: observedAt, snapshot };
  };

  const active = visit('1'.repeat(32));
  const withdrawn = visit('2'.repeat(32));
  await db.query(
    `INSERT INTO ci.reviewed_spatial_visits (user_id, visit_id, revision, observed_at, snapshot)
     VALUES ($1, $2, 2, $3, $4::jsonb), ($1, $5, 2, NULL, NULL)`,
    [userId, active.visit_id, active.observed_at, JSON.stringify(active.snapshot), withdrawn.visit_id],
  );

  return { active, withdrawn };
}
