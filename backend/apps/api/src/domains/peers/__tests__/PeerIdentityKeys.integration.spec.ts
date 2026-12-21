import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { LoggerService } from '@ci/common/logging';
import { UserEntity } from '@ci/domains/user';

import { databaseAvailability, resolveConnection } from '../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../__tests__/support/schemaLock';
import { PeerIdentityKeyEntity } from '../entities/PeerIdentityKeyEntity';
import { keySetId, signWithKeySet, verifyWithKeySet } from '../keySet';
import { PeerIdentityService } from '../services/PeerIdentityService';

/**
 * Each person's peer key set, against real Postgres: made once, one per person
 * even when two first uses race, never stored in the clear, and rotated to a
 * new key set with the old one kept for re-sending notices.
 *
 * Opt-in like the other peers suites: `PEERS_TEST_DATABASE_URL`, or the
 * `DATABASE_*` settings `yarn test` reads from the repo-root `.env`.
 */
const availability = databaseAvailability({ urlEnvVar: 'PEERS_TEST_DATABASE_URL' });
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[peers/PeerIdentityKeys.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

describeWithDatabase(`per-person peer keys — against real Postgres (${availability.target})`, () => {
  const alice = uuidv7();
  const carol = uuidv7();

  const noopLogger = {
    setContext: () => undefined,
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  } as unknown as LoggerService;

  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let service: PeerIdentityService;

  beforeAll(async () => {
    const connection = resolveConnection({ urlEnvVar: 'PEERS_TEST_DATABASE_URL' });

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
      entities: [UserEntity, PeerIdentityKeyEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });

    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'peer identity keys');

    for (const [id, label] of [
      [alice, 'PeerKeysAlice'],
      [carol, 'PeerKeysCarol'],
    ] as const) {
      await dataSource.query(
        `INSERT INTO ci.users (id, name, email, password, onboarded)
         VALUES ($1, $2, $3, 'x', true)
         ON CONFLICT (id) DO NOTHING`,
        [id, label, `peer.keys.${id}@example.test`],
      );
    }

    service = new PeerIdentityService(dataSource.getRepository(PeerIdentityKeyEntity), noopLogger);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      // ON DELETE CASCADE takes the keys.
      await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1)', [[alice, carol]]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  it('makes a key set the first time and returns the same one after', async () => {
    const first = await service.identityFor(alice);
    const again = await service.identityFor(alice);

    expect(first.keyId).toMatch(/^ck1:[A-Za-z0-9_-]{43}$/);
    expect(again.keyId).toBe(first.keyId);
    expect(await service.existingKeyIdFor(alice)).toBe(first.keyId);
  });

  it('signs with both keys of the key set its id names', async () => {
    const identity = await service.identityFor(alice);
    const message = Buffer.from('hello');
    const signatures = signWithKeySet(message, identity.signer);

    expect(keySetId(identity.publicKeys)).toBe(identity.keyId);
    expect(verifyWithKeySet(message, signatures, identity.publicKeys)).toBe(true);
    expect(identity.signer.keyid).toBe(identity.keyId);
  });

  it('gives two people two different key sets', async () => {
    const a = await service.identityFor(alice);
    const c = await service.identityFor(carol);

    expect(c.keyId).not.toBe(a.keyId);
    expect((await service.findActiveByKeyId(c.keyId))?.userId).toBe(carol);
    expect((await service.findActiveByKeyId(a.keyId))?.userId).toBe(alice);
  });

  it('keeps ONE key set per person when first uses race', async () => {
    const racer = uuidv7();
    await dataSource.query(
      `INSERT INTO ci.users (id, name, email, password, onboarded) VALUES ($1, 'PeerKeysRacer', $2, 'x', true)`,
      [racer, `peer.keys.${racer}@example.test`],
    );

    try {
      const results = await Promise.all(Array.from({ length: 6 }, () => service.identityFor(racer)));
      const rows = await dataSource.query(
        `SELECT key_id FROM ci.peer_identity_keys WHERE user_id = $1 AND status = 'active'`,
        [racer],
      );

      expect(rows).toHaveLength(1);
      expect(new Set(results.map((result) => result.keyId))).toEqual(new Set([rows[0].key_id]));
    } finally {
      await dataSource.query('DELETE FROM ci.users WHERE id = $1', [racer]);
    }
  });

  it('never stores the seeds in the clear', async () => {
    const identity = await service.identityFor(alice);
    const [row] = await dataSource.query(
      `SELECT private_seeds, public_keys, did_key FROM ci.peer_identity_keys WHERE key_id = $1`,
      [identity.keyId],
    );

    expect(row.private_seeds).toMatch(/^enc:v1:/);
    expect(row.private_seeds).not.toContain('mlDsa65');
    expect(Object.keys(row.public_keys).sort()).toEqual(['ed25519', 'mlDsa65']);
    expect(row.did_key).toBeNull();
  });

  it('rotates to a new key set and keeps the old one, retired, for re-sending the notice', async () => {
    const before = await service.identityFor(carol);
    const { previous, current } = await service.rotate(carol);

    expect(previous?.keyId).toBe(before.keyId);
    expect(current.keyId).not.toBe(before.keyId);
    expect(await service.findActiveByKeyId(before.keyId)).toBeNull();
    expect((await service.latestRetiredFor(carol))?.keyId).toBe(before.keyId);
  });

  it('never hands out a retired Ed25519 key from before key sets', async () => {
    const legacy = uuidv7();
    await dataSource.query(
      `INSERT INTO ci.users (id, name, email, password, onboarded) VALUES ($1, 'PeerKeysLegacy', $2, 'x', true)`,
      [legacy, `peer.keys.${legacy}@example.test`],
    );

    try {
      // The shape the key-set migration leaves an old key in.
      await dataSource.query(
        `INSERT INTO ci.peer_identity_keys (user_id, did_key, status, retired_at)
         VALUES ($1, 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK', 'retired', NOW())`,
        [legacy],
      );

      expect(await service.latestRetiredFor(legacy)).toBeNull();
      expect(await service.existingKeyIdFor(legacy)).toBeNull();
      expect((await service.identityFor(legacy)).keyId).toMatch(/^ck1:/);
    } finally {
      await dataSource.query('DELETE FROM ci.users WHERE id = $1', [legacy]);
    }
  });

  it('refuses an active row that is not a key set, in the database', async () => {
    await expect(
      dataSource.query(
        `INSERT INTO ci.peer_identity_keys (user_id, did_key, status)
         VALUES ($1, 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK', 'active')`,
        [alice],
      ),
    ).rejects.toThrow(/peer_identity_keys_kind_chk/);
  });

  it('answers nothing for a key set nobody here holds, or a did:key', async () => {
    expect(await service.findActiveByKeyId(`ck1:${'A'.repeat(43)}`)).toBeNull();
    expect(
      await service.findActiveByKeyId('did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'),
    ).toBeNull();
  });
});
