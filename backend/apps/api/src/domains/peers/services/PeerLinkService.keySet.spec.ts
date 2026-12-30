import { generateKeyPairSync } from 'node:crypto';

import { BadRequestException } from '@nestjs/common';
import { IsNull } from 'typeorm';

import { didKeyIdFor } from '../didKeyId';
import { generateKeySet } from '../keySet';
import { sovereignKeyIdFor } from '../sovereignKeyId';

import { PeerLinkService } from './PeerLinkService';

type Row = Record<string, unknown>;

const OWNER = 'owner-1';
const CTX = { userId: OWNER };
const DTO = { peerHandle: 'alice@alice.example', memoryEndpoint: 'https://memory.alice.example/agent/v1' };

const ed25519Jwk = () =>
  generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
const didKey = () => didKeyIdFor(ed25519Jwk()) as string;
const didKeri = () => sovereignKeyIdFor(ed25519Jwk()) as string;

function row(overrides: Row = {}): Row {
  return {
    id: 'link-1',
    ownerUserId: OWNER,
    peerHandle: DTO.peerHandle,
    displayName: null,
    memoryEndpoint: DTO.memoryEndpoint,
    peerIssuer: null,
    peerSubject: null,
    peerKeySet: null,
    personEntityId: null,
    trustTier: 'stranger',
    status: 'active',
    revokedAt: null,
    ...overrides,
  };
}

/** `current` is what a lookup by handle finds (the link being edited); `live` is what any other `find` finds. */
function makeService(opts: { current?: Row[]; live?: Row[] } = {}) {
  const repository = {
    find: jest.fn(async ({ where }: { where: Row }) =>
      where.peerHandle !== undefined ? (opts.current ?? []) : (opts.live ?? []),
    ),
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockImplementation((value: unknown) => value),
    save: jest.fn().mockImplementation((value: unknown) => Promise.resolve({ ...(value as object) })),
  };
  const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn() };
  const grantService = { revokeForPeerLink: jest.fn().mockResolvedValue(0) };
  const service = new PeerLinkService(repository as never, logger as never, grantService as never);

  return { service, repository };
}

describe('PeerLinkService.upsert — a key-set (ck1) identity', () => {
  const alice = generateKeySet();

  it('writes a ck1 link with the keys its id names', async () => {
    const { service, repository } = makeService();

    await service.upsert(CTX as never, {
      ...DTO,
      peerIssuer: 'ck1',
      peerSubject: alice.keyId,
      peerKeySet: alice.publicKeys,
    });

    expect(repository.save).toHaveBeenCalledWith(
      expect.objectContaining({ peerIssuer: 'ck1', peerSubject: alice.keyId, peerKeySet: alice.publicKeys }),
    );
  });

  it('refuses a ck1 link with no keys: nothing could ever verify against it', async () => {
    const { service, repository } = makeService();

    await expect(
      service.upsert(CTX as never, { ...DTO, peerIssuer: 'ck1', peerSubject: alice.keyId }),
    ).rejects.toThrow(/made with an invite code/);
    expect(repository.save).not.toHaveBeenCalled();
  });

  it('refuses a ck1 link whose keys do not hash to its subject', async () => {
    const { service, repository } = makeService();

    await expect(
      service.upsert(CTX as never, {
        ...DTO,
        peerIssuer: 'ck1',
        peerSubject: alice.keyId,
        peerKeySet: generateKeySet().publicKeys,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repository.save).not.toHaveBeenCalled();
  });

  it.each([
    ['a free-text subject', 'alice'],
    ['a did:key subject', didKey()],
    ['a malformed ck1 id', 'ck1:short'],
  ])('refuses %s under the ck1 issuer', async (_name, subject) => {
    const { service, repository } = makeService();

    await expect(
      service.upsert(CTX as never, {
        ...DTO,
        peerIssuer: 'ck1',
        peerSubject: subject,
        peerKeySet: alice.publicKeys,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repository.save).not.toHaveBeenCalled();
  });

  it.each(['did:key', 'https://portal.example', 'CK1'])(
    'refuses a ck1 subject bound under the issuer %s',
    async (issuer) => {
      const { service, repository } = makeService();

      await expect(
        service.upsert(CTX as never, { ...DTO, peerIssuer: issuer, peerSubject: alice.keyId }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.save).not.toHaveBeenCalled();
    },
  );

  it('refuses a key set on a link that is not a ck1 link', async () => {
    const { service, repository } = makeService();

    await expect(
      service.upsert(CTX as never, {
        ...DTO,
        peerIssuer: 'https://portal.example',
        peerSubject: 'portal-sub-1',
        peerKeySet: alice.publicKeys,
      }),
    ).rejects.toThrow(/Only a ck1 link records a key set/);
    expect(repository.save).not.toHaveBeenCalled();
  });

  it('moves a ck1 link to a new key set, with the new keys', async () => {
    const next = generateKeySet();
    const bound = row({ peerIssuer: 'ck1', peerSubject: alice.keyId, peerKeySet: alice.publicKeys });
    const { service, repository } = makeService({ current: [bound] });

    await service.upsert(CTX as never, {
      ...DTO,
      peerIssuer: 'ck1',
      peerSubject: next.keyId,
      peerKeySet: next.publicKeys,
    });

    expect(repository.save).toHaveBeenCalledWith(
      expect.objectContaining({ peerSubject: next.keyId, peerKeySet: next.publicKeys }),
    );
  });

  it('keeps the stored keys through an edit that sends the stored pair back', async () => {
    const bound = row({ peerIssuer: 'ck1', peerSubject: alice.keyId, peerKeySet: alice.publicKeys });
    const { service, repository } = makeService({ current: [bound] });

    await service.upsert(CTX as never, {
      ...DTO,
      peerIssuer: 'ck1',
      peerSubject: alice.keyId,
      trustTier: 'trusted',
    });

    expect(repository.save).toHaveBeenCalledWith(
      expect.objectContaining({ trustTier: 'trusted', peerKeySet: alice.publicKeys }),
    );
  });

  it('drops the keys when a ck1 link is re-bound to a Portal identity', async () => {
    const bound = row({ peerIssuer: 'ck1', peerSubject: alice.keyId, peerKeySet: alice.publicKeys });
    const { service, repository } = makeService({ current: [bound] });

    await service.upsert(CTX as never, {
      ...DTO,
      peerIssuer: 'https://portal.example',
      peerSubject: 'portal-sub-1',
    });

    expect(repository.save).toHaveBeenCalledWith(
      expect.objectContaining({ peerIssuer: 'https://portal.example', peerKeySet: null }),
    );
  });
});

describe('PeerLinkService.upsert — no new link by an Ed25519 key alone (ADR 005)', () => {
  it.each([
    ['did:key', () => didKey()],
    ['did:keri', () => didKeri()],
  ])('refuses binding a link under %s', async (issuer, subject) => {
    const { service, repository } = makeService();

    await expect(
      service.upsert(CTX as never, { ...DTO, peerIssuer: issuer, peerSubject: subject() }),
    ).rejects.toThrow(/no longer made/);
    expect(repository.save).not.toHaveBeenCalled();
  });

  it('refuses a self-certifying Ed25519 subject under any other DID-looking issuer', async () => {
    const { service, repository } = makeService();

    await expect(
      service.upsert(CTX as never, { ...DTO, peerIssuer: 'did:web', peerSubject: didKey() }),
    ).rejects.toThrow(/no longer made/);
    expect(repository.save).not.toHaveBeenCalled();
  });

  describe('a link made before key sets', () => {
    const subject = didKey();
    const legacy = () => row({ peerIssuer: 'did:key', peerSubject: subject, trustTier: 'family' });

    // `PeerLinkResolver.updatePeerLink` sends the stored pair back with every edit. The owner must still
    // be able to rename, lower or end such a link.
    it('can still be renamed or re-tiered, with the stored pair sent back unchanged', async () => {
      const { service, repository } = makeService({ current: [legacy()] });

      await service.upsert(CTX as never, {
        ...DTO,
        peerIssuer: 'did:key',
        peerSubject: subject,
        displayName: 'Alice',
        trustTier: 'stranger',
      });

      expect(repository.save).toHaveBeenCalledWith(
        expect.objectContaining({ displayName: 'Alice', trustTier: 'stranger', peerSubject: subject }),
      );
    });

    it('cannot be re-pointed at another did:key', async () => {
      const { service, repository } = makeService({ current: [legacy()] });

      await expect(
        service.upsert(CTX as never, { ...DTO, peerIssuer: 'did:key', peerSubject: didKey() }),
      ).rejects.toThrow(/no longer made/);
      expect(repository.save).not.toHaveBeenCalled();
    });
  });

  it('leaves a Portal identity alone, whatever its subject looks like', async () => {
    const { service, repository } = makeService();

    await service.upsert(CTX as never, {
      ...DTO,
      peerIssuer: 'https://portal.example',
      peerSubject: 'did-like:sub',
    });

    expect(repository.save).toHaveBeenCalledWith(
      expect.objectContaining({ peerIssuer: 'https://portal.example', peerKeySet: null }),
    );
  });
});

describe('PeerLinkService.findActiveByKeySetId', () => {
  it('asks only for live ck1 links naming exactly that id', async () => {
    const { service, repository } = makeService();
    const { keyId } = generateKeySet();

    await service.findActiveByKeySetId(keyId);

    expect(repository.find).toHaveBeenCalledWith({
      where: { peerIssuer: 'ck1', peerSubject: keyId, status: 'active', revokedAt: IsNull() },
    });
  });

  it.each([didKey(), didKeri(), 'a'.repeat(43), ''])(
    'finds nothing for %j, without asking',
    async (keyid) => {
      const { service, repository } = makeService();

      await expect(service.findActiveByKeySetId(keyid)).resolves.toEqual([]);
      expect(repository.find).not.toHaveBeenCalled();
    },
  );
});
