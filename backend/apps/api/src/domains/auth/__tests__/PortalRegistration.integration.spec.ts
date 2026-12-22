import { createHash, randomUUID } from 'node:crypto';

import { BadRequestException, ConflictException } from '@nestjs/common';
import { DataSource, type DataSourceOptions } from 'typeorm';

import config from '@ci/configuration';

import { ScratchDatabase, scratchDatabaseAvailability } from '../../__tests__/support/scratchDatabase';
import { PortalRegistrationEntity } from '../entities/PortalRegistrationEntity';
import { PortalRegistrationStateEntity } from '../entities/PortalRegistrationStateEntity';
import { MAX_REGISTRATIONS_PER_USER, PortalRegistrationService } from '../services/PortalRegistrationService';

const availability = scratchDatabaseAvailability();
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[auth/PortalRegistration.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(180_000);

const deviceId = () => `sh-${randomUUID()}`;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describeWithDatabase('Companion account registration against real PostgreSQL', () => {
  let scratch: ScratchDatabase;
  let dataSource: DataSource;
  let service: PortalRegistrationService;
  let alice: string;
  let bob: string;
  const saved = {
    publicBaseUrl: config.auth.oidc.publicBaseUrl,
    issuerUrl: config.auth.oidc.issuerUrl,
    deviceId: config.ciPortal.deviceId,
    portalEnabled: config.auth.portal.enabled,
  };

  beforeAll(async () => {
    scratch = await ScratchDatabase.create({ createdBy: 'auth/PortalRegistration.integration.spec' });
    await scratch.assertOwn();
    dataSource = new DataSource({
      ...(scratch.dataSource.options as DataSourceOptions),
      entities: [PortalRegistrationEntity, PortalRegistrationStateEntity],
    } as DataSourceOptions);
    await dataSource.initialize();
    service = new PortalRegistrationService(
      dataSource,
      { listForUser: async () => [] } as never,
      { setContext: () => undefined, debug: () => undefined } as never,
    );
  });

  afterAll(async () => {
    config.auth.oidc.publicBaseUrl = saved.publicBaseUrl;
    config.auth.oidc.issuerUrl = saved.issuerUrl;
    config.ciPortal.deviceId = saved.deviceId;
    config.auth.portal.enabled = saved.portalEnabled;

    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }

    if (scratch) {
      await scratch.drop();
    }
  });

  const makeUser = async () => {
    const id = randomUUID();
    await dataSource.query(
      `INSERT INTO ci.users(id, name, email, password) VALUES ($1, 'Fixture', $2, 'x')`,
      [id, `portal-registration-${id}@example.test`],
    );

    return id;
  };

  beforeEach(async () => {
    config.auth.oidc.publicBaseUrl = '';
    config.auth.oidc.issuerUrl = 'https://portal.example.test';
    config.ciPortal.deviceId = '';
    config.auth.portal.enabled = true;
    alice = await makeUser();
    bob = await makeUser();
  });

  /** Start adding `url`, from a browser at it, and return the state the Portal would hand back. */
  const startFor = async (userId: string, url = 'https://memory.example.com') => {
    const { redirectUrl } = await service.start(userId, { url, name: 'Home' }, url);

    return new URL(redirectUrl).searchParams.get('state')!;
  };

  const rows = (userId: string) =>
    dataSource.query(
      'SELECT device_id, url, portal_origin FROM ci.portal_registrations WHERE user_id = $1 ORDER BY url',
      [userId],
    );
  const pendingFor = (userId: string) =>
    dataSource.query(
      `SELECT state_hash, url, expires_at - now() AS left_to_live
         FROM ci.portal_registration_states WHERE user_id = $1`,
      [userId],
    );

  it('sends the person to the Portal with the address, a name and a state kept only as its hash', async () => {
    const { redirectUrl } = await service.start(
      alice,
      { url: 'https://Memory.Example.com/' },
      'https://memory.example.com',
    );
    const redirect = new URL(redirectUrl);
    const state = redirect.searchParams.get('state')!;

    expect(redirect.origin + redirect.pathname).toBe('https://portal.example.test/self-hosted/add');
    expect(redirect.searchParams.get('url')).toBe('https://memory.example.com');
    expect(redirect.searchParams.get('name')).toBe('memory.example.com');
    expect(redirect.searchParams.get('token_algs')).toBe('EdDSA,ML-DSA-65');
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const [pending] = await pendingFor(alice);
    expect(pending).toMatchObject({ state_hash: sha256(state), url: 'https://memory.example.com' });
    expect(pending.left_to_live.minutes).toBe(9);
  });

  it('records the id for the user and address the state was issued for', async () => {
    const state = await startFor(alice);
    const id = deviceId();

    await expect(service.complete({ state, deviceId: id })).resolves.toBe('added');

    expect(await rows(alice)).toEqual([
      { device_id: id, url: 'https://memory.example.com', portal_origin: 'https://portal.example.test' },
    ]);
    expect(await rows(bob)).toEqual([]);
    await expect(service.isRegistered([id])).resolves.toBe(true);
    await expect(service.isRegisteredBy(alice, [id])).resolves.toBe(true);
    await expect(service.isRegisteredBy(bob, [id])).resolves.toBe(false);
    await expect(service.isRegistered([deviceId()])).resolves.toBe(false);
  });

  it('takes a state once, whatever arrives with it the second time', async () => {
    const state = await startFor(alice);
    const first = deviceId();

    await expect(service.complete({ state, deviceId: first })).resolves.toBe('added');
    await expect(service.complete({ state, deviceId: deviceId() })).resolves.toBe('expired');

    expect((await rows(alice)).map((row: { device_id: string }) => row.device_id)).toEqual([first]);
  });

  it('lets only one of two simultaneous callbacks through', async () => {
    const state = await startFor(alice);

    const results = await Promise.all([
      service.complete({ state, deviceId: deviceId() }),
      service.complete({ state, deviceId: deviceId() }),
    ]);

    expect(results.sort()).toEqual(['added', 'expired']);
    expect(await rows(alice)).toHaveLength(1);
  });

  it('refuses a state past its ten minutes, and one it never issued', async () => {
    const state = await startFor(alice);
    await dataSource.query(
      `UPDATE ci.portal_registration_states SET expires_at = now() - interval '1 second' WHERE user_id = $1`,
      [alice],
    );

    await expect(service.complete({ state, deviceId: deviceId() })).resolves.toBe('expired');
    await expect(service.complete({ state: 'never-issued', deviceId: deviceId() })).resolves.toBe('expired');
    await expect(service.complete({ deviceId: deviceId() })).resolves.toBe('expired');
    expect(await rows(alice)).toEqual([]);
  });

  it.each([
    ['cancelled', { error: 'cancelled' }, 'cancelled'],
    ['a Portal error', { error: 'server_error' }, 'failed'],
    ['an error with an id', { error: 'cancelled', deviceId: deviceId() }, 'cancelled'],
    ['no id', {}, 'failed'],
    ["a Hub's device id", { deviceId: '3f2b9c1e-0000-4000-8000-000000000000' }, 'failed'],
    ['a malformed id', { deviceId: 'sh-short' }, 'failed'],
  ])('spends the state and adds nothing on %s', async (_label, answer, result) => {
    const state = await startFor(alice);

    await expect(service.complete({ state, ...answer })).resolves.toBe(result);

    expect(await rows(alice)).toEqual([]);
    expect(await pendingFor(alice)).toEqual([]);
    await expect(service.complete({ state, deviceId: deviceId() })).resolves.toBe('expired');
  });

  it('keeps one row per address and per id', async () => {
    const [first, second] = [deviceId(), deviceId()];
    await service.complete({ state: await startFor(alice), deviceId: first });
    // Removed in the Portal and added again: a new id for the same address.
    await service.complete({ state: await startFor(alice), deviceId: second });

    expect((await rows(alice)).map((row: { device_id: string }) => row.device_id)).toEqual([second]);
    await expect(service.isRegistered([first])).resolves.toBe(false);

    // The same id answering for another address replaces the old address.
    await service.complete({
      state: await startFor(alice, 'https://other.example.com'),
      deviceId: second,
    });

    expect((await rows(alice)).map((row: { url: string }) => row.url)).toEqual(['https://other.example.com']);
  });

  it('lets two accounts add the same address, each with its own id', async () => {
    const [aliceId, bobId] = [deviceId(), deviceId()];
    await service.complete({ state: await startFor(alice), deviceId: aliceId });
    await service.complete({ state: await startFor(bob), deviceId: bobId });

    await expect(service.isRegisteredBy(alice, [aliceId])).resolves.toBe(true);
    await expect(service.isRegisteredBy(bob, [aliceId])).resolves.toBe(false);
    await expect(service.isRegisteredBy(bob, [bobId])).resolves.toBe(true);
  });

  it(`keeps at most ${MAX_REGISTRATIONS_PER_USER} per account, dropping the oldest`, async () => {
    for (let i = 0; i < MAX_REGISTRATIONS_PER_USER; i += 1) {
      await dataSource.query(
        `INSERT INTO ci.portal_registrations (user_id, device_id, url, portal_origin, created_at)
         VALUES ($1, $2, $3, 'https://portal.example.test', now() - make_interval(days => $4))`,
        [alice, deviceId(), `https://m${i}.example.com`, MAX_REGISTRATIONS_PER_USER - i],
      );
    }

    await service.complete({ state: await startFor(alice, 'https://new.example.com'), deviceId: deviceId() });

    const urls = (await rows(alice)).map((row: { url: string }) => row.url);
    expect(urls).toHaveLength(MAX_REGISTRATIONS_PER_USER);
    expect(urls).toContain('https://new.example.com');
    expect(urls).not.toContain('https://m0.example.com');
  });

  it('removes one registration or all of them, never another account’s', async () => {
    const [one, two, bobs] = [deviceId(), deviceId(), deviceId()];
    await service.complete({ state: await startFor(alice), deviceId: one });
    await service.complete({ state: await startFor(alice, 'https://two.example.com'), deviceId: two });
    await service.complete({ state: await startFor(bob), deviceId: bobs });

    await service.remove(alice, bobs);
    expect(await rows(bob)).toHaveLength(1);

    await service.remove(alice, one);
    expect((await rows(alice)).map((row: { device_id: string }) => row.device_id)).toEqual([two]);

    await service.remove(alice);
    expect(await rows(alice)).toEqual([]);
    expect(await rows(bob)).toHaveLength(1);
  });

  it('lists the account’s registrations with their scope and audience', async () => {
    const id = deviceId();
    config.auth.oidc.publicBaseUrl = 'http://127.0.0.1:8642';
    await service.complete({ state: await startFor(alice, 'http://127.0.0.1:8642'), deviceId: id });

    await expect(service.status(alice)).resolves.toEqual({
      available: true,
      unavailableReason: null,
      portalUrl: 'https://portal.example.test',
      allowedUrls: ['http://127.0.0.1:8642'],
      companionAccountConnected: false,
      companionSignInAvailable: true,
      registrations: [
        {
          deviceId: id,
          resource: `urn:ci:device:${id}`,
          url: 'http://127.0.0.1:8642',
          scope: 'this-computer',
          portalUrl: 'https://portal.example.test',
          createdAt: expect.any(Date),
          tokenAlgsCurrent: false,
          postQuantumOnly: false,
        },
      ],
    });
  });

  describe('the signatures the Portal holds for this Memory', () => {
    const currentOf = async (userId: string) =>
      (await service.status(userId)).registrations[0]?.tokenAlgsCurrent;

    it('are current once the Portal says it kept every one this Memory checks', async () => {
      await service.complete({
        state: await startFor(alice),
        deviceId: deviceId(),
        tokenAlgs: 'EdDSA,ML-DSA-65',
      });

      await expect(currentOf(alice)).resolves.toBe(true);
    });

    it('are not, from a Portal that kept fewer or said nothing, until the Memory is added again', async () => {
      const id = deviceId();

      await service.complete({ state: await startFor(alice), deviceId: id, tokenAlgs: 'EdDSA' });
      await expect(currentOf(alice)).resolves.toBe(false);

      await service.complete({ state: await startFor(alice), deviceId: id });
      await expect(currentOf(alice)).resolves.toBe(false);

      await service.complete({ state: await startFor(alice), deviceId: id, tokenAlgs: 'ML-DSA-65,EdDSA' });
      await expect(currentOf(alice)).resolves.toBe(true);
    });

    it('requires ML-DSA-65 once the Portal says it signs with it, and keeps requiring it when added again', async () => {
      const id = deviceId();
      const required = async () => (await service.status(alice)).registrations[0]?.postQuantumOnly;

      await service.complete({ state: await startFor(alice), deviceId: id, tokenAlgs: 'EdDSA,ML-DSA-65' });
      await expect(required()).resolves.toBe(false);
      await expect(service.requiresMlDsa([id])).resolves.toBe(false);
      await expect(service.requiresMlDsaAnywhere()).resolves.toBe(false);

      await service.complete({
        state: await startFor(alice),
        deviceId: id,
        tokenAlgs: 'EdDSA,ML-DSA-65',
        tokenAlg: 'ML-DSA-65',
      });
      await expect(required()).resolves.toBe(true);
      await expect(service.requiresMlDsa([id])).resolves.toBe(true);
      await expect(service.requiresMlDsa([deviceId()])).resolves.toBe(false);
      await expect(service.requiresMlDsaAnywhere()).resolves.toBe(true);

      // A later answer without it does not bring Ed25519 back.
      await service.complete({ state: await startFor(alice), deviceId: id, tokenAlgs: 'EdDSA' });
      await expect(required()).resolves.toBe(true);
    });

    it('takes no other name as the one the Portal signs with', async () => {
      const id = deviceId();

      await service.complete({ state: await startFor(alice), deviceId: id, tokenAlg: 'EdDSA' });
      await service.complete({ state: await startFor(alice), deviceId: id, tokenAlg: 'ML-DSA-87' });

      await expect(service.requiresMlDsa([id])).resolves.toBe(false);
    });

    it('keeps only names that look like signatures', async () => {
      const id = deviceId();

      await service.complete({
        state: await startFor(alice),
        deviceId: id,
        tokenAlgs: ' EdDSA ,EdDSA,bad name,ML-DSA-65,' + 'x'.repeat(33),
      });

      const [row] = await dataSource.query<{ token_algs: string[] }[]>(
        'SELECT token_algs FROM ci.portal_registrations WHERE user_id = $1',
        [alice],
      );
      expect(row?.token_algs).toEqual(['EdDSA', 'ML-DSA-65']);
    });
  });

  it('starts from APP_BASE_URL when no address is given, and checks what it is given', async () => {
    config.auth.oidc.publicBaseUrl = 'https://home.example.com';
    const { redirectUrl } = await service.start(alice, {});
    expect(new URL(redirectUrl).searchParams.get('url')).toBe('https://home.example.com');

    await expect(service.start(alice, { url: 'http://home.example.com' })).rejects.toThrow(
      BadRequestException,
    );

    config.auth.oidc.publicBaseUrl = '';
    await expect(service.start(alice, {})).rejects.toThrow(BadRequestException);
  });

  it('takes the browser’s own address or APP_BASE_URL’s origin', async () => {
    config.auth.oidc.publicBaseUrl = 'https://Home.example.com/';
    const browser = 'https://nas.example.net';
    const added = async (url: string | undefined, origin?: string) =>
      new URL((await service.start(alice, { url }, origin)).redirectUrl).searchParams.get('url');

    await expect(added(browser, browser)).resolves.toBe(browser);
    await expect(added('https://home.example.com', browser)).resolves.toBe('https://home.example.com');
    await expect(added('https://home.example.com')).resolves.toBe('https://home.example.com');
    await expect(added(undefined, browser)).resolves.toBe('https://home.example.com');
    await expect(added('http://localhost:8642', 'http://localhost:8642')).resolves.toBe(
      'http://localhost:8642',
    );
  });

  it.each([
    ['one that is neither', 'https://other.example.com', 'https://nas.example.net'],
    ['the browser’s host on another port', 'https://nas.example.net:8443', 'https://nas.example.net'],
    ['the browser’s host over another scheme', 'http://localhost:8642', 'https://localhost:8642'],
    ['a name under APP_BASE_URL’s', 'https://a.home.example.com', 'https://nas.example.net'],
    ['the browser’s, from a request without Origin', 'https://nas.example.net', undefined],
    ['any but APP_BASE_URL’s from an opaque origin', 'https://nas.example.net', 'null'],
    ['the browser’s, when Origin carries a path', 'https://nas.example.net', 'https://nas.example.net/x'],
  ])('refuses %s', async (_label, url, origin) => {
    config.auth.oidc.publicBaseUrl = 'https://home.example.com';

    await expect(service.start(alice, { url }, origin)).rejects.toThrow(
      'Only the address you are using Memory at now, or the one in APP_BASE_URL, can be added.',
    );
    expect(await pendingFor(alice)).toEqual([]);
  });

  it('refuses every address with neither APP_BASE_URL nor an Origin to match', async () => {
    await expect(service.start(alice, { url: 'https://memory.example.com' })).rejects.toThrow(
      BadRequestException,
    );
    expect(await pendingFor(alice)).toEqual([]);
  });

  it('offers the browser’s address then APP_BASE_URL’s, each once and only if it can be added', async () => {
    const offered = async (origin?: string) => (await service.status(alice, origin)).allowedUrls;
    config.auth.oidc.publicBaseUrl = 'https://home.example.com';

    await expect(offered('https://nas.example.net')).resolves.toEqual([
      'https://nas.example.net',
      'https://home.example.com',
    ]);
    await expect(offered('https://home.example.com')).resolves.toEqual(['https://home.example.com']);
    // An IP address cannot be added.
    await expect(offered('http://192.168.1.20:8642')).resolves.toEqual(['https://home.example.com']);
    await expect(offered()).resolves.toEqual(['https://home.example.com']);

    config.auth.oidc.publicBaseUrl = '';
    await expect(offered('http://192.168.1.20:8642')).resolves.toEqual([]);
    await expect(offered()).resolves.toEqual([]);
  });

  it('adds nothing for a Memory a Hub installed, or with Companion sign-in off', async () => {
    config.ciPortal.deviceId = 'hub-device';
    await expect(service.start(alice, { url: 'https://memory.example.com' })).rejects.toThrow(
      ConflictException,
    );

    config.ciPortal.deviceId = '';
    config.auth.portal.enabled = false;
    await expect(service.start(alice, { url: 'https://memory.example.com' })).rejects.toThrow(
      ConflictException,
    );
    expect(await pendingFor(alice)).toEqual([]);
  });

  it('goes with the account', async () => {
    await service.complete({ state: await startFor(alice), deviceId: deviceId() });
    await startFor(alice, 'https://pending.example.com');

    await dataSource.query('DELETE FROM ci.users WHERE id = $1', [alice]);

    expect(await rows(alice)).toEqual([]);
    expect(await pendingFor(alice)).toEqual([]);
  });
});
