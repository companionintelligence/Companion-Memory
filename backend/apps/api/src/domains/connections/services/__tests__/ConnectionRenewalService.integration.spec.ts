import { randomUUID } from 'node:crypto';

import { DataSource } from 'typeorm';
import type { PostgresDataSourceOptions } from 'typeorm/driver/postgres/PostgresDataSourceOptions';

import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { ScratchDatabase, scratchDatabaseAvailability } from '../../../__tests__/support/scratchDatabase';
import { ConnectionEntity } from '../../entities/ConnectionEntity';
import { ProviderEntity } from '../../entities/ProviderEntity';
import { SignInEndedError } from '../../utils/signInEnded';
import { ConnectionRenewalService } from '../ConnectionRenewalService';
import { ConnectionService } from '../ConnectionService';

/**
 * Two processes, one connection, REAL POSTGRES. The service that is asked for a new token takes each
 * refresh token once, as CI Portal does, so the second of two renewals with the same one is refused as
 * if the sign-in were dead. Only the advisory lock keeps that from marking a healthy connection, and a
 * mock cannot show that it does.
 */
const availability = scratchDatabaseAvailability();
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[ConnectionRenewalService.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(600_000);

describeWithDatabase(`ConnectionRenewalService (${availability.target})`, () => {
  let scratch: ScratchDatabase;
  let mapped: DataSource;
  let userId: string;
  const providerId = randomUUID();
  const logger = { setContext() {}, warn() {}, error() {}, log() {} };

  beforeAll(async () => {
    scratch = await ScratchDatabase.create({ createdBy: 'ConnectionRenewalService.integration' });
    await scratch.assertOwn();
    const { host, port, username, password, database } = scratch.dataSource
      .options as PostgresDataSourceOptions;
    mapped = new DataSource({
      type: 'postgres',
      host,
      port,
      username,
      password,
      database,
      entities: [ConnectionEntity, ProviderEntity, UserEntity],
      synchronize: false,
      extra: { max: 4 },
    });
    await mapped.initialize();
    userId = await createSyntheticTestUser(
      (sql, params) => mapped.query(sql, params),
      'connection-renewal-owner',
    );
    await mapped.query(
      `INSERT INTO ci.providers (id, name, auth_type) VALUES ($1::uuid, 'oauth-service', 'oauth2')`,
      [providerId],
    );
  });

  afterAll(async () => {
    await mapped?.destroy();
    await scratch?.drop();
  });

  const connections = () => mapped.getRepository(ConnectionEntity);

  async function connect(
    row: Partial<Pick<ConnectionEntity, 'accessToken' | 'refreshToken' | 'tokenExpiry' | 'active'>>,
  ) {
    const id = randomUUID();
    await connections().insert({ id, userId, providerId, active: true, needsReauth: false, ...row });

    return ConnectionEntity.toEgressType(
      await connections().findOneOrFail({ where: { id }, relations: { provider: true } }),
    );
  }

  it('gives two processes one renewal, and leaves the connection unmarked', async () => {
    let valid = 'refresh-1';
    const refreshAccessToken = jest.fn(async ({ refreshToken }: { refreshToken: string | null }) => {
      const accepted = refreshToken === valid;
      if (accepted) {
        valid = 'refresh-2';
      }

      await new Promise((resolve) => setTimeout(resolve, 200));

      if (!accepted) {
        throw new SignInEndedError('No stored tokens found');
      }

      return { accessToken: 'access-2', refreshToken: valid, tokenExpiry: new Date(Date.now() + 3_600_000) };
    });
    const process = () =>
      new ConnectionRenewalService(
        mapped,
        { getClientByProviderId: () => ({ refreshAccessToken }) } as never,
        logger as never,
      );
    const stale = await connect({ accessToken: 'access-1', refreshToken: 'refresh-1' });

    const answers = await Promise.all([process().renew(stale), process().renew(stale)]);

    expect(answers.map((c) => c.accessToken)).toEqual(['access-2', 'access-2']);
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    await expect(connections().findOneByOrFail({ id: stale.id })).resolves.toMatchObject({
      needsReauth: false,
      refreshToken: 'refresh-2',
    });
  });

  it('keeps the mark of a sign-in that ended', async () => {
    const stale = await connect({ accessToken: 'access-1', refreshToken: 'spent' });
    const refreshAccessToken = jest.fn().mockRejectedValue(new SignInEndedError('invalid_grant'));
    const service = new ConnectionRenewalService(
      mapped,
      { getClientByProviderId: () => ({ refreshAccessToken }) } as never,
      logger as never,
    );

    await expect(service.renew(stale)).rejects.toBeInstanceOf(SignInEndedError);
    await expect(connections().findOneByOrFail({ id: stale.id })).resolves.toMatchObject({
      needsReauth: true,
      refreshToken: 'spent',
    });
  });

  it('marks an expired access token only when there is nothing to renew it with', async () => {
    const past = new Date(Date.now() - 60_000);
    const dead = await connect({ accessToken: 'a', tokenExpiry: past });
    const others = [
      await connect({ accessToken: 'a', refreshToken: 'r', tokenExpiry: past }),
      await connect({ accessToken: 'a', tokenExpiry: new Date(Date.now() + 3_600_000) }),
      await connect({ accessToken: 'a', tokenExpiry: null }),
      await connect({ accessToken: 'a', tokenExpiry: past, active: false }),
    ];

    await new ConnectionService(connections()).markExpiredSignIns();

    const marked = async (id: string) => (await connections().findOneByOrFail({ id })).needsReauth;
    expect(await marked(dead.id)).toBe(true);
    expect(await Promise.all(others.map((c) => marked(c.id)))).toEqual([false, false, false, false]);
  });
});
