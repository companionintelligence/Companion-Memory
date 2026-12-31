import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { LoggerService } from '@ci/common/logging';

import { databaseAvailability, resolveConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { ObjectObservationEntity } from '../../entities/ObjectObservationEntity';
import { platformIdentity } from '../../identity';
import { ObjectObservationService, touchObjectLastSeen } from '../ObjectObservationService';

/**
 * The SQL-shaped guarantees `ObjectObservationService.spec.ts` can only assert
 * by string-matching the emitted statement, EXECUTED against real Postgres.
 *
 * That file's header docstring has claimed since it was written that these
 * guarantees are "proved against real Postgres in the gated block at the
 * end" — there was no such block; every one of the following was only ever
 * checked by grepping the SQL text a mock captured. A mock cannot know that
 * `ST_MakePoint(u.lon, u.lat)` is the CORRECT argument order (Postgres wants
 * X, Y — lon, then lat) as opposed to a plausible-looking transposition, or
 * that `WHERE NOT o.confirmed_by_user` actually excludes the row it names
 * rather than a typo'd always-true predicate, or that the two `COALESCE(...)
 * || excluded....` clauses really merge instead of one of them silently
 * replacing. All four are executed here:
 *
 *  1. Both `ON CONFLICT` arbiters (source triple, derived detection key)
 *     genuinely dedupe a real re-detection into an UPDATE, not a second row.
 *  2. The resolution columns are excluded from `DO UPDATE SET` in fact, not
 *     merely absent from the SQL text — an unconfirmed row's re-detection
 *     refreshes its detection columns while its resolution survives.
 *  3. The confirmation guard freezes a confirmed row entirely, detection
 *     columns included, by executing a real re-detection against one and
 *     reading back what changed (nothing).
 *  4. `attributes`/`metadata` MERGE across a re-detection instead of one
 *     writer's bag clobbering the other's.
 *  5. `ST_MakePoint(lon, lat)` lands coordinates the right way round — read
 *     back through `ST_X`/`ST_Y`, which only agree with the input if the
 *     call ordered its arguments correctly.
 *
 * Opt-in: set `MEMORY_TEST_DATABASE_URL` (or `DATABASE_URL`) to a database
 * with the migrations applied — `databaseAvailability` probes it and this
 * suite SKIPS legibly, never fails, when nothing is reachable.
 *
 *   MEMORY_TEST_DATABASE_URL=postgres://companion:pw@localhost:5432/companion \
 *     yarn workspace @ci/be-api jest ObjectObservationService.integration
 */

const availability = databaseAvailability({ urlEnvVar: 'MEMORY_TEST_DATABASE_URL' });
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[memory/ObjectObservationService.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

describeWithDb(`ObjectObservationService — the write statement, in Postgres (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let service: ObjectObservationService;

  const owner = { userId: uuidv7() };

  const noopLogger = {
    setContext: () => undefined,
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  } as unknown as LoggerService;

  beforeAll(async () => {
    const connection = resolveConnection({ urlEnvVar: 'MEMORY_TEST_DATABASE_URL' });

    if (connection == null) {
      throw new Error('databaseAvailability passed but no connection resolved');
    }

    dataSource = new DataSource({
      type: 'postgres',
      ...(connection.url != null
        ? { url: connection.url }
        : {
            host: connection.host,
            port: connection.port,
            username: connection.username,
            password: connection.password,
            database: connection.database,
          }),
      entities: [ObjectObservationEntity],
    });
    await dataSource.initialize();

    // SHARED: this suite commits rows in ci.object_observations/ci.users,
    // which a migration suite may be altering inside its own transaction. See
    // domains/__tests__/support/schemaLock.ts.
    schemaLock = await acquireSchemaWriteLock(dataSource, 'memory/ObjectObservationService.integration');

    await dataSource.query(
      `INSERT INTO ci.users (id, name, email)
            VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [owner.userId, 'Owner spec fixture', `owner.${owner.userId}@example.invalid`],
    );

    service = new ObjectObservationService(
      dataSource.getRepository(ObjectObservationEntity),
      dataSource,
      noopLogger,
    );
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query('DELETE FROM ci.object_observations WHERE user_id = $1', [owner.userId]);
      await dataSource.query('DELETE FROM ci.objects WHERE user_id = $1', [owner.userId]);
      await dataSource.query('DELETE FROM ci.product_models WHERE user_id = $1', [owner.userId]);
      await dataSource.query('DELETE FROM ci.content WHERE user_id = $1', [owner.userId]);
      await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = $1', [owner.userId]);
      await dataSource.query('DELETE FROM ci.users WHERE id = $1', [owner.userId]);
      // Before destroy(): the lock is held on a runner from this pool.
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  /** A photo of the owner's for a sighting to be on: `content_id` names one of the account's own rows. */
  const insertPhoto = async (): Promise<string> => {
    const contentId = uuidv7();

    // A content row stands on its entity (content_id_entities_fk).
    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, owner_user_id, name) VALUES ($1, 'Content', $2, 'A photo')`,
      [contentId, owner.userId],
    );
    await dataSource.query('INSERT INTO ci.content (id, user_id) VALUES ($1, $2)', [contentId, owner.userId]);

    return contentId;
  };

  const countRows = async (contentId: string): Promise<number> => {
    const [{ count }] = await dataSource.query(
      'SELECT COUNT(*)::int AS count FROM ci.object_observations WHERE content_id = $1',
      [contentId],
    );

    return count as number;
  };

  const rawRow = async (id: string) => {
    const [row] = await dataSource.query(
      `SELECT label, bbox, attributes, metadata, resolved_object_id, resolved_product_id, resolution_method,
              resolution_confidence, confirmed_by_user,
              ST_X(location_coordinates::geometry) AS lon,
              ST_Y(location_coordinates::geometry) AS lat
         FROM ci.object_observations WHERE observation_id = $1`,
      [id],
    );

    return row as
      | {
          label: string;
          bbox: unknown;
          attributes: Record<string, unknown>;
          metadata: Record<string, unknown>;
          resolved_object_id: string | null;
          resolved_product_id: string | null;
          resolution_method: string;
          resolution_confidence: number | null;
          confirmed_by_user: boolean;
          lon: number | null;
          lat: number | null;
        }
      | undefined;
  };

  it("retiring a scan's removed Tags deletes only those sightings and counts them, in Postgres", async () => {
    // What ObservationPromoteStage writes for a Companion Scan scan's Tags: keyed `mesh:<scope>:<key>`, metadata.source
    // 'mesh_objects'. Its retire step ran first and named a column the table does not have (`o.id`), so every Scan push
    // failed the stage with "column o.id does not exist" and wrote no sighting at all.
    const contentId = await insertPhoto();
    const scope = `scan-${contentId}`;
    const tag = (key: string, source = 'mesh_objects') => {
      const identity = platformIdentity('companion-scan', `mesh:${scope}:${key}`);

      return {
        observedAt: new Date('2026-12-25T02:00:00.000Z'),
        label: key,
        contentId,
        metadata: { source },
        sourceType: 'promote.observation',
        sourceSystem: identity.system,
        sourceId: identity.id,
      };
    };

    await service.createMany(owner, [tag('bed'), tag('lamp'), tag('rug'), tag('photo-sighting', 'photo')]);
    expect(await countRows(contentId)).toBe(4);

    const kept = platformIdentity('companion-scan', `mesh:${scope}:bed`);
    const retired = await service.retireMeshSightings(owner, {
      sourceSystem: kept.system,
      sourceType: 'promote.observation',
      keyPrefix: `mesh:${scope}:`,
      keep: [kept.id],
    });

    expect(retired).toBe(2);
    const left = await dataSource.query<Array<{ label: string }>>(
      'SELECT label FROM ci.object_observations WHERE content_id = $1 ORDER BY label',
      [contentId],
    );
    // The kept Tag stays, as does a sighting that did not come from mesh_objects.
    expect(left.map((row) => row.label)).toEqual(['bed', 'photo-sighting']);
    // Nothing left to retire is a count of 0, not an error.
    await expect(
      service.retireMeshSightings(owner, {
        sourceSystem: kept.system,
        sourceType: 'promote.observation',
        keyPrefix: `mesh:${scope}:`,
        keep: [kept.id],
      }),
    ).resolves.toBe(0);
  });

  it('fills only a missing model on the original unconfirmed sightings of the same capture', async () => {
    const original = uuidv7();
    const retry = uuidv7();
    const file = uuidv7();
    const peer = uuidv7();
    const scanId = 'scan-' + original;
    const sourceSystem = 'companion-scan';
    const scan = { eventId: retry, scanId, sourceSystem };
    const capture = { scan_id: scanId, glb_filename: 'room.glb', objects: [{ label: 'chair' }] };
    const partial = {
      ...capture,
      file_ids: [],
      glb_file_id: null,
      glb_skipped_reason: 'upload failed (HTTP 503)',
    };
    const recovered = { ...capture, file_ids: [file], glb_file_id: file };
    const update = (metadata: Record<string, unknown>) =>
      dataSource.query('UPDATE ci.events SET metadata = $2::jsonb WHERE event_id = $1', [retry, metadata]);

    await dataSource.query("INSERT INTO ci.users (id,name,email) VALUES ($1,'Peer',$2)", [
      peer,
      peer + '@example.invalid',
    ]);
    try {
      await dataSource.query(
        `INSERT INTO ci.entities (entity_id, entity_type, owner_user_id, name)
         VALUES ($1, 'Event', $3, 'Original'), ($2, 'Event', $3, 'Retry')`,
        [original, retry, owner.userId],
      );
      await dataSource.query(
        `INSERT INTO ci.events (event_id,user_id,start_time,event_type,source_type,source_system,source_id,metadata,created_at)
         VALUES ($1,$3,'2026-01-02','capture.scan','capture',$4,$5,$6,'2026-01-03'),
                ($2,$3,'2026-01-02','capture.scan','capture',$4,$7,$8,'2026-01-04')`,
        [original, retry, owner.userId, sourceSystem, scanId, partial, scanId + ':abcdef012345', recovered],
      );
      await dataSource.query(
        `INSERT INTO ci.files (id,filename,content_type,variant,bucket,key,hash,user_id)
         VALUES ($1,'room.glb','model/gltf-binary','ORIGINAL','static',gen_random_uuid(),$2,$3)`,
        [file, 'hash-' + file, peer],
      );
      await service.createMany(
        owner,
        ['chair', 'confirmed'].map((label) => {
          const identity = platformIdentity(sourceSystem, original, label);

          return {
            label,
            observedAt: new Date('2026-01-02'),
            sourceType: 'promote.observation',
            sourceSystem: identity.system,
            sourceId: identity.id,
            eventId: original,
            sourceKind: 'live_camera' as const,
            metadata: { scan_id: scanId, promoted_by: 'promote.observation' },
          };
        }),
      );
      await dataSource.query(
        "UPDATE ci.object_observations SET confirmed_by_user = true WHERE event_id = $1 AND label = 'confirmed'",
        [original],
      );

      // No cross-account reference, no deleted file, no changed evidence or stale refusal.
      expect(await service.linkRecoveredScanModel(owner, scan)).toBe(0);
      await dataSource.query('UPDATE ci.files SET user_id = $2, deleted_at = now() WHERE id = $1', [
        file,
        owner.userId,
      ]);
      expect(await service.linkRecoveredScanModel(owner, scan)).toBe(0);
      await dataSource.query('UPDATE ci.files SET deleted_at = NULL WHERE id = $1', [file]);
      expect(await service.linkRecoveredScanModel({ userId: peer }, scan)).toBe(0);
      await update({ ...recovered, objects: [{ label: 'different' }] });
      expect(await service.linkRecoveredScanModel(owner, scan)).toBe(0);
      await update({ ...recovered, glb_skipped_reason: 'refused' });
      expect(await service.linkRecoveredScanModel(owner, scan)).toBe(0);
      await update({ ...recovered, file_ids: [] });
      expect(await service.linkRecoveredScanModel(owner, scan)).toBe(0);
      await update(recovered);
      await dataSource.query('UPDATE ci.events SET is_deleted = true WHERE event_id = $1', [retry]);
      expect(await service.linkRecoveredScanModel(owner, scan)).toBe(0);
      await dataSource.query('UPDATE ci.events SET is_deleted = false, source_id = $2 WHERE event_id = $1', [
        retry,
        scanId + '#replacement-2:abcdef012345',
      ]);
      expect(await service.linkRecoveredScanModel(owner, scan)).toBe(0);
      await dataSource.query('UPDATE ci.events SET source_id = $2 WHERE event_id = $1', [
        retry,
        scanId + ':abcdef012345',
      ]);
      expect(await service.linkRecoveredScanModel(owner, scan)).toBe(1);
      expect(await service.linkRecoveredScanModel(owner, scan)).toBe(0);
      expect(
        await dataSource.query(
          'SELECT label, file_id FROM ci.object_observations WHERE event_id = $1 ORDER BY label',
          [original],
        ),
      ).toEqual([
        { label: 'chair', file_id: file },
        { label: 'confirmed', file_id: null },
      ]);
      expect(
        await dataSource.query('SELECT metadata FROM ci.events WHERE event_id = $1', [original]),
      ).toEqual([{ metadata: partial }]);
    } finally {
      await dataSource.query('DELETE FROM ci.object_observations WHERE event_id = $1', [original]);
      await dataSource.query('DELETE FROM ci.events WHERE event_id IN ($1,$2)', [original, retry]);
      await dataSource.query('DELETE FROM ci.files WHERE id = $1', [file]);
      await dataSource.query('DELETE FROM ci.users WHERE id = $1', [peer]);
    }
  });

  it('GUARD 1 (triple arbiter) — a re-detection with the same source triple UPDATES the row, never inserts a second one', async () => {
    const contentId = await insertPhoto();
    const identity = platformIdentity('cv-server', `det-${contentId}`);

    const [first] = (
      await service.createMany(owner, [
        {
          observedAt: new Date('2026-05-01T10:00:00.000Z'),
          label: 'coffee mug',
          contentId,
          sourceType: 'cv_detection',
          sourceSystem: identity.system,
          sourceId: identity.id,
        },
      ])
    ).written;

    await service.createMany(owner, [
      {
        observedAt: new Date('2026-05-01T10:00:05.000Z'),
        label: 'ceramic mug',
        contentId,
        sourceType: 'cv_detection',
        sourceSystem: identity.system,
        sourceId: identity.id,
      },
    ]);

    expect(await countRows(contentId)).toBe(1);
    const row = await rawRow(first.id);
    expect(row?.label).toBe('ceramic mug');
  });

  it('GUARD 1 (detection-key arbiter) — a re-detection with the same content/detector/bbox UPDATES the row, never inserts a second one', async () => {
    const contentId = await insertPhoto();
    const bbox = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };

    const [first] = (
      await service.createMany(owner, [
        {
          observedAt: new Date('2026-05-01T10:00:00.000Z'),
          label: 'coffee mug',
          contentId,
          detector: 'yolov8',
          bbox,
        },
      ])
    ).written;

    await service.createMany(owner, [
      {
        observedAt: new Date('2026-05-01T10:00:05.000Z'),
        label: 'ceramic mug',
        contentId,
        detector: 'yolov8',
        bbox,
      },
    ]);

    expect(await countRows(contentId)).toBe(1);
    const row = await rawRow(first.id);
    expect(row?.label).toBe('ceramic mug');
  });

  it('GUARD 2 (exclusion list) — resolution survives a re-detection on an UNCONFIRMED row, while detection columns refresh', async () => {
    const contentId = await insertPhoto();
    const bbox = { x: 0.5, y: 0.5, w: 0.1, h: 0.1 };

    const [created] = (
      await service.createMany(owner, [
        {
          observedAt: new Date('2026-05-01T10:00:00.000Z'),
          label: 'desk lamp',
          contentId,
          detector: 'yolov8',
          bbox,
        },
      ])
    ).written;

    // A machine resolution — NOT a confirmation. The row stays unconfirmed.
    await service.resolve(owner, created.id, { resolutionMethod: 'label', resolutionConfidence: 0.62 });

    // Re-detection: different label, same arbiter (content + detector + bbox).
    await service.createMany(owner, [
      {
        observedAt: new Date('2026-05-01T10:05:00.000Z'),
        label: 'floor lamp',
        contentId,
        detector: 'yolov8',
        bbox,
      },
    ]);

    const row = await rawRow(created.id);

    // Detection columns DID refresh...
    expect(row?.label).toBe('floor lamp');
    // ...but the resolution reached before the re-detection was not touched —
    // resolved_object_id/resolution_method/resolution_confidence are absent
    // from DO UPDATE SET entirely, independent of the confirmed_by_user guard.
    expect(row?.resolution_method).toBe('label');
    expect(row?.resolution_confidence).toBeCloseTo(0.62, 5);
    expect(row?.confirmed_by_user).toBe(false);
  });

  it('GUARD 3 (confirmation freeze) — a re-detection on a CONFIRMED row changes nothing, not even the detection columns', async () => {
    const contentId = await insertPhoto();
    const bbox = { x: 0.6, y: 0.1, w: 0.2, h: 0.2 };

    const [created] = (
      await service.createMany(owner, [
        {
          observedAt: new Date('2026-05-01T10:00:00.000Z'),
          label: 'coffee mug',
          contentId,
          detector: 'yolov8',
          bbox,
        },
      ])
    ).written;

    await service.confirm(owner, created.id, true);

    const result = await service.createMany(owner, [
      {
        observedAt: new Date('2026-05-01T10:05:00.000Z'),
        label: 'travel mug',
        contentId,
        detector: 'yolov8',
        bbox,
        detectionConfidence: 0.99,
      },
    ]);

    // Excluded by the WHERE NOT o.confirmed_by_user guard, not written.
    expect(result.written).toHaveLength(0);
    expect(result.protectedByConfirmation).toBe(1);

    const row = await rawRow(created.id);
    // The label a human confirmed survives, byte for byte — a detector
    // re-run does not get to relabel it out from under them.
    expect(row?.label).toBe('coffee mug');
    expect(row?.confirmed_by_user).toBe(true);
  });

  it('GUARD 4 (jsonb merge) — attributes and metadata MERGE across a re-detection instead of replacing', async () => {
    const contentId = await insertPhoto();
    const bbox = { x: 0.2, y: 0.2, w: 0.1, h: 0.1 };

    const [created] = (
      await service.createMany(owner, [
        {
          observedAt: new Date('2026-05-01T10:00:00.000Z'),
          label: 'coffee mug',
          contentId,
          detector: 'yolov8',
          bbox,
          attributes: { color: 'red' },
          metadata: { reviewer_note: 'looks chipped' },
        },
      ])
    ).written;

    await service.createMany(owner, [
      {
        observedAt: new Date('2026-05-01T10:05:00.000Z'),
        label: 'coffee mug',
        contentId,
        detector: 'yolov8',
        bbox,
        attributes: { count: 2 },
        metadata: { batch: 'nightly-scan' },
      },
    ]);

    const row = await rawRow(created.id);

    // Neither writer's bag clobbered the other's.
    expect(row?.attributes).toEqual({ color: 'red', count: 2 });
    expect(row?.metadata).toEqual({ reviewer_note: 'looks chipped', batch: 'nightly-scan' });
  });

  it('GUARD 5 (ST_MakePoint argument order) — coordinates land as (lon, lat), not transposed', async () => {
    const contentId = await insertPhoto();
    // London. Distinct enough in both axes that a lon/lat swap cannot pass by
    // coincidence (lat is in-range as a longitude too, near-Greenwich, so this
    // specifically is NOT a case where a transposition would accidentally
    // read back correctly).
    const lat = 51.5074;
    const lon = -0.1278;

    const [created] = (
      await service.createMany(owner, [
        {
          observedAt: new Date('2026-05-01T10:00:00.000Z'),
          label: 'coffee mug',
          contentId,
          coordinates: { lat, lon },
        },
      ])
    ).written;

    const row = await rawRow(created.id);

    expect(row?.lon).toBeCloseTo(lon, 6);
    expect(row?.lat).toBeCloseTo(lat, 6);
  });

  /** A catalog product to link sightings and things to: `resolved_product_id` has a foreign key to it. */
  const insertProduct = async (title: string): Promise<string> => {
    const productId = uuidv7();

    await dataSource.query(`INSERT INTO ci.product_models (product_id, user_id, title) VALUES ($1, $2, $3)`, [
      productId,
      owner.userId,
      title,
    ]);

    return productId;
  };

  /** An owned thing to link sightings to: `resolved_object_id` has a foreign key to ci.objects. */
  const insertThing = async (name: string, productId: string | null = null): Promise<string> => {
    const objectId = uuidv7();

    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, owner_user_id, linked_table, linked_id)
       VALUES ($1::uuid, 'Item', $2, $3::uuid, 'objects', $1::uuid)`,
      [objectId, name, owner.userId],
    );
    await dataSource.query(
      `INSERT INTO ci.objects (object_id, user_id, entity_type, product_id)
       VALUES ($1::uuid, $2::uuid, 'Item', $3::uuid)`,
      [objectId, owner.userId, productId],
    );

    return objectId;
  };

  /**
   * A sighting linked to `thingId` (and to `productId`, when given) and confirmed, as "Yes" on the thing's
   * page leaves it.
   */
  const linkedSighting = async (thingId: string, label: string, productId?: string): Promise<string> => {
    const [created] = (
      await service.createMany(owner, [
        {
          observedAt: new Date('2026-05-02T10:00:00.000Z'),
          label,
          contentId: await insertPhoto(),
          detector: 'yolov8',
          bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
        },
      ])
    ).written;

    await service.confirm(owner, created.id, true, {
      resolvedObjectId: thingId,
      ...(productId !== undefined && { resolvedProductId: productId }),
    });

    return created.id;
  };

  const queued = async (): Promise<string[]> => (await service.findForReview(owner)).map((row) => row.id);

  it('"No" on a thing sends the sighting back to the review queue, and no machine links it again', async () => {
    const thingId = await insertThing('Blue mug');
    const sightingId = await linkedSighting(thingId, 'mug');

    expect(await queued()).not.toContain(sightingId);

    await service.sendBackToReview(owner, sightingId);

    const row = await rawRow(sightingId);
    expect(row?.resolved_object_id).toBeNull();
    expect(row?.confirmed_by_user).toBe(false);
    expect(row?.resolution_method).toBe('user');
    expect(row?.metadata).toEqual(expect.objectContaining({ sentBackToReview: true }));
    expect(await queued()).toContain(sightingId);

    // A machine resolution is refused on a person's answer, so the same thing is not linked again.
    await service.resolve(owner, sightingId, { resolvedObjectId: thingId, resolutionMethod: 'embedding' });
    expect((await rawRow(sightingId))?.resolved_object_id).toBeNull();
    expect(await queued()).toContain(sightingId);
  });

  it('takes a sent-back sighting out of the queue once it gets an answer there', async () => {
    const mugId = await insertThing('Green mug');
    const otherMugId = await insertThing('Red mug');
    const notAThing = await linkedSighting(mugId, 'cup');
    const anotherThing = await linkedSighting(mugId, 'mug');

    await service.sendBackToReview(owner, notAThing);
    await service.sendBackToReview(owner, anotherThing);
    expect(await queued()).toEqual(expect.arrayContaining([notAThing, anotherThing]));

    // "Not a thing" (rejectObservation).
    await service.confirm(owner, notAThing, false, { resolvedObjectId: null, resolvedProductId: null });
    // "This is…" the right thing.
    await service.confirm(owner, anotherThing, true, { resolvedObjectId: otherMugId });

    const queue = await queued();
    expect(queue).not.toContain(notAThing);
    expect(queue).not.toContain(anotherThing);
    expect((await rawRow(notAThing))?.metadata).not.toHaveProperty('sentBackToReview');
    expect((await rawRow(anotherThing))?.metadata).not.toHaveProperty('sentBackToReview');
    expect((await rawRow(anotherThing))?.resolved_object_id).toBe(otherMugId);
  });

  it('"No" on a thing keeps the sighting\'s product link and the sighting still waits in review', async () => {
    const mugModel = await insertProduct('Stoneware mug');
    const thingId = await insertThing('Blue mug', mugModel);
    const sightingId = await linkedSighting(thingId, 'mug', mugModel);

    await service.sendBackToReview(owner, sightingId, thingId);

    const row = await rawRow(sightingId);
    expect(row?.resolved_object_id).toBeNull();
    expect(row?.resolved_product_id).toBe(mugModel);
    expect(await queued()).toContain(sightingId);
  });

  it("picking a thing in review takes that thing's product, or keeps the sighting's when the thing has none", async () => {
    const mugModel = await insertProduct('Stoneware mug');
    const cupModel = await insertProduct('Glass cup');
    const wrongMug = await insertThing('Blue mug', mugModel);
    const cup = await insertThing('Tall cup', cupModel);
    const unknownMug = await insertThing('Old mug');

    const toCup = await linkedSighting(wrongMug, 'cup', mugModel);
    const toUnknown = await linkedSighting(wrongMug, 'mug', mugModel);

    await service.sendBackToReview(owner, toCup, wrongMug);
    await service.sendBackToReview(owner, toUnknown, wrongMug);

    // "This is…" in Things > Review sightings names the thing only.
    await service.confirm(owner, toCup, true, { resolvedObjectId: cup });
    await service.confirm(owner, toUnknown, true, { resolvedObjectId: unknownMug });

    expect(await rawRow(toCup)).toEqual(
      expect.objectContaining({ resolved_object_id: cup, resolved_product_id: cupModel }),
    );
    expect(await rawRow(toUnknown)).toEqual(
      expect.objectContaining({ resolved_object_id: unknownMug, resolved_product_id: mugModel }),
    );
  });

  describe('a person linking a sighting moves the thing\'s "last seen"', () => {
    const lastSeen = async (objectId: string): Promise<Date | null> => {
      const [row] = (await dataSource.query(
        `SELECT last_seen_at FROM ci.objects WHERE object_id = $1::uuid`,
        [objectId],
      )) as Array<{ last_seen_at: Date | null }>;

      return row?.last_seen_at ?? null;
    };

    const sighting = async (label: string, observedAt: string, placeEntityId?: string): Promise<string> => {
      const [created] = (
        await service.createMany(owner, [
          {
            observedAt: new Date(observedAt),
            label,
            contentId: await insertPhoto(),
            detector: 'yolov8',
            bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
            ...(placeEntityId !== undefined && { placeEntityId }),
          },
        ])
      ).written;

      return created.id;
    };

    it('"This is…" in review sets it to when the sighting was taken', async () => {
      const lamp = await insertThing('Desk lamp');
      const sightingId = await sighting('desk lamp', '2026-05-02T10:00:00.000Z');

      expect(await lastSeen(lamp)).toBeNull();

      await service.confirm(owner, sightingId, true, { resolvedObjectId: lamp });

      expect(await lastSeen(lamp)).toEqual(new Date('2026-05-02T10:00:00.000Z'));
    });

    it('"Yes" on a sighting already linked to the thing sets it too', async () => {
      const kettle = await insertThing('Tea kettle');
      const sightingId = await sighting('tea kettle', '2026-05-03T08:00:00.000Z');

      await service.resolve(owner, sightingId, {
        resolvedObjectId: kettle,
        resolutionMethod: 'embedding',
        resolutionConfidence: 0.6,
      });
      await service.confirm(owner, sightingId, true);

      expect(await lastSeen(kettle)).toEqual(new Date('2026-05-03T08:00:00.000Z'));
    });

    it('takes the place the sighting was taken at along, for Recently seen', async () => {
      const kitchen = uuidv7();
      await dataSource.query(
        `INSERT INTO ci.entities (entity_id, entity_type, name, owner_user_id) VALUES ($1::uuid, 'Place', 'Kitchen', $2::uuid)`,
        [kitchen, owner.userId],
      );
      const kettle = await insertThing('Tea kettle');
      const sightingId = await sighting('tea kettle', '2026-05-05T07:30:00.000Z', kitchen);

      await service.confirm(owner, sightingId, true, { resolvedObjectId: kettle });

      const [row] = (await dataSource.query(
        `SELECT last_seen_at, last_seen_place_entity_id FROM ci.objects WHERE object_id = $1::uuid`,
        [kettle],
      )) as Array<{ last_seen_at: Date | null; last_seen_place_entity_id: string | null }>;
      expect(row).toEqual({
        last_seen_at: new Date('2026-05-05T07:30:00.000Z'),
        last_seen_place_entity_id: kitchen,
      });
    });

    it("leaves another account's thing alone", async () => {
      const someoneElse = { userId: uuidv7() };
      await dataSource.query(
        `INSERT INTO ci.users (id, name, email) VALUES ($1::uuid, 'Other spec fixture', $2)`,
        [someoneElse.userId, `other.${someoneElse.userId}@example.invalid`],
      );
      const theirs = uuidv7();
      try {
        await dataSource.query(
          `INSERT INTO ci.entities (entity_id, entity_type, name, owner_user_id, linked_table, linked_id)
           VALUES ($1::uuid, 'Item', 'Their lamp', $2::uuid, 'objects', $1::uuid)`,
          [theirs, someoneElse.userId],
        );
        await dataSource.query(
          `INSERT INTO ci.objects (object_id, user_id, entity_type) VALUES ($1::uuid, $2::uuid, 'Item')`,
          [theirs, someoneElse.userId],
        );
        const sightingId = await sighting('lamp', '2026-05-06T09:00:00.000Z');

        await expect(service.confirm(owner, sightingId, true, { resolvedObjectId: theirs })).rejects.toThrow(
          /is not a row of ci.objects in this account/,
        );
        // The write's own account check, reached without the refusal in front of it.
        await touchObjectLastSeen(dataSource, owner.userId, theirs, {
          observedAt: new Date('2026-05-06T09:00:00.000Z'),
          placeEntityId: null,
        });
        expect(await lastSeen(theirs)).toBeNull();
      } finally {
        await dataSource.query('DELETE FROM ci.objects WHERE user_id = $1', [someoneElse.userId]);
        await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = $1', [someoneElse.userId]);
        await dataSource.query('DELETE FROM ci.users WHERE id = $1', [someoneElse.userId]);
      }
    });

    it('never walks it backwards for an older sighting', async () => {
      const mug = await insertThing('Blue mug');
      const newer = await sighting('mug', '2026-05-04T09:00:00.000Z');
      const older = await sighting('cup', '2026-04-01T09:00:00.000Z');

      await service.confirm(owner, newer, true, { resolvedObjectId: mug });
      await service.confirm(owner, older, true, { resolvedObjectId: mug });

      expect(await lastSeen(mug)).toEqual(new Date('2026-05-04T09:00:00.000Z'));
    });

    it('leaves it alone for a retraction, though the sighting stays linked', async () => {
      const mug = await insertThing('Blue mug');
      const sightingId = await sighting('mug', '2026-05-07T09:00:00.000Z');

      // Linked by a machine, which does not move it here, so a retraction that did would show.
      await service.resolve(owner, sightingId, {
        resolvedObjectId: mug,
        resolutionMethod: 'embedding',
        resolutionConfidence: 0.6,
      });
      await service.confirm(owner, sightingId, false);

      expect(await lastSeen(mug)).toBeNull();
    });
  });

  it('"No" on a sighting linked only to a product clears that link and sends it back', async () => {
    const mugModel = await insertProduct('Stoneware mug');
    const [created] = (
      await service.createMany(owner, [
        {
          observedAt: new Date('2026-05-02T10:00:00.000Z'),
          label: 'mug',
          contentId: await insertPhoto(),
          detector: 'yolov8',
          bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
        },
      ])
    ).written;

    await service.confirm(owner, created.id, true, { resolvedProductId: mugModel });
    await service.sendBackToReview(owner, created.id);

    const row = await rawRow(created.id);
    expect(row?.resolved_product_id).toBeNull();
    expect(row?.metadata).toEqual(expect.objectContaining({ sentBackToReview: true }));
    expect(await queued()).toContain(created.id);
  });

  it('does not put a sighting answered "Not a thing" back in the queue', async () => {
    const thingId = await insertThing('Grey mug');
    const sightingId = await linkedSighting(thingId, 'jar');

    await service.confirm(owner, sightingId, false, { resolvedObjectId: null, resolvedProductId: null });
    await service.sendBackToReview(owner, sightingId);

    expect((await rawRow(sightingId))?.metadata).not.toHaveProperty('sentBackToReview');
    expect(await queued()).not.toContain(sightingId);

    // A machine sweep never reads the sent-back rows.
    const sentBackId = await linkedSighting(thingId, 'bowl');
    await service.sendBackToReview(owner, sentBackId);
    const machineQueue = await service.findForReview(owner, 100, 0, { sentBack: false });

    expect(await queued()).toContain(sentBackId);
    expect(machineQueue.map((row) => row.id)).not.toContain(sentBackId);
  });

  it("refuses a sighting on another account's photo, though content_id has no key", async () => {
    const other = uuidv7();
    const theirPhoto = uuidv7();

    await dataSource.query(`INSERT INTO ci.users (id, name, email) VALUES ($1, $2, $3)`, [
      other,
      'Someone else',
      `other.${other}@example.invalid`,
    ]);
    // A content row stands on its entity (content_id_entities_fk).
    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, owner_user_id, name) VALUES ($1, 'Content', $2, 'Their photo')`,
      [theirPhoto, other],
    );
    await dataSource.query('INSERT INTO ci.content (id, user_id) VALUES ($1, $2)', [theirPhoto, other]);

    try {
      await expect(
        service.createMany(owner, [
          {
            observedAt: new Date('2026-05-01T10:00:00.000Z'),
            label: 'coffee mug',
            contentId: theirPhoto,
            sourceType: 'cv_detection',
            sourceSystem: platformIdentity('cv-server', `det-${theirPhoto}`).system,
            sourceId: platformIdentity('cv-server', `det-${theirPhoto}`).id,
          },
        ]),
      ).rejects.toThrow(
        `content_id ${theirPhoto} is not a row of ci.content in this account, so the sighting was refused.`,
      );
    } finally {
      await dataSource.query('DELETE FROM ci.content WHERE id = $1', [theirPhoto]);
      await dataSource.query('DELETE FROM ci.entities WHERE entity_id = $1', [theirPhoto]);
      await dataSource.query('DELETE FROM ci.users WHERE id = $1', [other]);
    }
  });

  // A sighting on a photo that names no content row is refused like one on another account's photo,
  // while a file id that names no file is taken: files are purged while the sightings in them stay.
  it('refuses a photo that does not exist, and takes a file that is gone', async () => {
    const missing = uuidv7();
    const detection = (link: Record<string, string>, key: string) => ({
      observedAt: new Date('2026-05-01T10:00:00.000Z'),
      label: 'coffee mug',
      sourceType: 'cv_detection' as const,
      sourceSystem: platformIdentity('cv-server', key).system,
      sourceId: platformIdentity('cv-server', key).id,
      ...link,
    });

    await expect(
      service.createMany(owner, [detection({ contentId: missing }, `det-${missing}`)]),
    ).rejects.toThrow(
      `content_id ${missing} is not a row of ci.content in this account, so the sighting was refused.`,
    );

    const { written } = await service.createMany(owner, [detection({ fileId: missing }, `file-${missing}`)]);

    expect(written).toHaveLength(1);
  });
});
