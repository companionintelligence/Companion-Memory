import type { DataSource } from 'typeorm';

/** The same opaque IDs can occur in multiple accounts. Two live records,
 * a dialogue and a withdrawal let archive and erasure tests check that. */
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
  const second = visit('5'.repeat(32));
  second.observed_at = '2026-01-02T00:00:00.000Z';
  second.snapshot.observedAt = second.observed_at;
  const withdrawn = visit('2'.repeat(32));
  await db.query(
    `INSERT INTO ci.reviewed_spatial_visits (user_id, visit_id, revision, observed_at, snapshot)
     VALUES ($1, $2, 2, $3, $4::jsonb), ($1, $5, 2, NULL, NULL), ($1,$6,2,$7,$8::jsonb)`,
    [
      userId,
      active.visit_id,
      active.observed_at,
      JSON.stringify(active.snapshot),
      withdrawn.visit_id,
      second.visit_id,
      second.observed_at,
      JSON.stringify(second.snapshot),
    ],
  );
  const dialogue = {
    review_owner: userId,
    before_id: active.visit_id,
    after_id: second.visit_id,
    before_revision: 2,
    after_revision: 2,
    version: 1,
    plans: [1, 2].map(() => ({
      outlines: [
        [
          [0, 0],
          [2, 0],
          [2, 3],
        ],
      ],
      walls: [],
      openings: [],
    })),
    turns: [
      {
        id: '4cd1902a-8170-4470-908a-09a14fe9b717',
        guide: 'oscar',
        question: 'Private test question',
        answer: 'A private answer',
        record: 'a',
        objectId: null,
      },
    ],
  };
  await db.query(
    `INSERT INTO ci.spatial_dialogues (review_owner,before_id,after_id,before_revision,after_revision,version,turns,plans)
     VALUES ($1,$2,$3,2,2,1,$4::jsonb,$5::jsonb)`,
    [
      userId,
      active.visit_id,
      second.visit_id,
      JSON.stringify(dialogue.turns),
      JSON.stringify(dialogue.plans),
    ],
  );

  await db.query(
    `INSERT INTO ci.spatial_rooms (review_owner,before_id,after_id,before_revision,after_revision,record,version,room)
      VALUES ($1,$2,$3,2,2,'a',1,$4::jsonb)`,
    [
      userId,
      active.visit_id,
      second.visit_id,
      JSON.stringify({
        mesh: {
          origin: 'import',
          source: 'mesh',
          xyz: [0, 0, 0, 3000, 0, 0, 0, 0, 3000, 0, 1800, 0],
          indices: [0, 1, 2, 0, 1, 3],
        },
        marks: null,
        position: null,
      }),
    ],
  );

  const entry = { name: 'Option A', decision: 'preferred', note: 'Private design note' };
  await db.query(
    `UPDATE ci.spatial_designs SET version=1, design=$4::jsonb, history=$5::jsonb
      WHERE review_owner=$1 AND before_id=$2 AND after_id=$3 AND record='a'`,
    [
      userId,
      active.visit_id,
      second.visit_id,
      JSON.stringify({
        layouts: [{ name: entry.name, items: [] }],
        selected: 0,
        decision: entry.decision,
        note: entry.note,
        aisle: null,
        tolerance: 0,
      }),
      JSON.stringify([{ ...entry, version: 1 }]),
    ],
  );

  return { active, withdrawn, dialogue };
}
