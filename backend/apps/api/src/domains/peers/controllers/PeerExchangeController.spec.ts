import { generateKeyPairSync } from 'node:crypto';

import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

import { InMemoryConsumptionStore } from '@ci/domains/consumption';

import { didKeyIdFor } from '../didKeyId';
import { newIdentityChallenge, verifyIdentityProof } from '../identityProof';
import { rotationNotice } from '../keyNotices';
import { generateKeySet, signerFromSeeds } from '../keySet';
import { PeerSignatureService } from '../services/PeerSignatureService';

import { PeerExchangeController } from './PeerExchangeController';

// Created on first read: the configuration is read while modules load, before
// this file's own top-level statements run.
const shared = globalThis as { __peerExchangeConfig?: Record<string, unknown> };
const peersConfig: Record<string, unknown> = (shared.__peerExchangeConfig ??= {});

jest.mock('@ci/configuration', () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'peers') {
          return ((globalThis as { __peerExchangeConfig?: Record<string, unknown> }).__peerExchangeConfig ??=
            {});
        }

        return (jest.requireActual('@ci/configuration').default as Record<string, unknown>)[prop];
      },
    },
  ),
}));

const ENDPOINT = 'https://us.example/api/agent/v1';

function person() {
  const signer = signerFromSeeds(generateKeySet().seeds)!;

  return { userId: 'user-1', keyId: signer.keyid, publicKeys: signer.publicKeys, signer };
}

/** A canonical Ed25519 `did:key`: the identifier of a key that is no longer accepted. */
function didKey(): string {
  const { publicKey } = generateKeyPairSync('ed25519');

  return didKeyIdFor(publicKey.export({ format: 'jwk' }) as Record<string, unknown>) as string;
}

function makeController(
  identities: Array<ReturnType<typeof person>> = [],
  askEnabled = true,
  inviteService: Record<string, jest.Mock> = {
    receive: jest.fn().mockResolvedValue({ v: 2, keyId: 'x', name: 'A' }),
  },
  noticeService: Record<string, jest.Mock> = { applyRotation: jest.fn(), applyUnlink: jest.fn() },
) {
  const identityService = {
    findActiveByKeyId: jest.fn(async (keyId: string) => identities.find((i) => i.keyId === keyId) ?? null),
  };
  const rateLimitService = { consumeExchange: jest.fn() };
  const featureService = { isFeatureEnabled: jest.fn().mockResolvedValue(askEnabled) };
  const logger = { setContext: jest.fn(), warn: jest.fn(), log: jest.fn() };
  const signatureService = new PeerSignatureService(new InMemoryConsumptionStore(), logger as never);
  const controller = new PeerExchangeController(
    identityService as never,
    inviteService as never,
    noticeService as never,
    signatureService,
    rateLimitService as never,
    featureService as never,
    logger as never,
  );

  return { controller, identityService, rateLimitService, inviteService, noticeService };
}

beforeEach(() => {
  for (const key of Object.keys(peersConfig)) {
    delete peersConfig[key];
  }

  peersConfig.memoryEndpoint = ENDPOINT;
});

describe('GET /agent/v1/identity/:keyId', () => {
  it('proves the key set at the published endpoint, for the caller’s challenge', async () => {
    const alice = person();
    const { controller, rateLimitService } = makeController([alice]);
    const challenge = newIdentityChallenge();

    const doc = await controller.identity(alice.keyId, challenge);

    expect(doc.v).toBe(2);
    expect(verifyIdentityProof(doc, { keyId: alice.keyId, endpoint: ENDPOINT, challenge })).toEqual(
      alice.publicKeys,
    );
    expect(rateLimitService.consumeExchange).toHaveBeenCalledWith({
      issuer: 'identity',
      subject: alice.keyId,
    });
  });

  it('is a 404 for a key set nobody here holds', async () => {
    const { controller } = makeController([]);

    await expect(controller.identity(person().keyId, newIdentityChallenge())).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it.each([undefined, '', 'short', 'x'.repeat(200), 'has space in it and is long enough'])(
    'refuses challenge %j',
    async (challenge) => {
      const alice = person();
      const { controller, identityService } = makeController([alice]);

      await expect(controller.identity(alice.keyId, challenge)).rejects.toBeInstanceOf(BadRequestException);
      expect(identityService.findActiveByKeyId).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a did:key (an Ed25519 key alone)', didKey()],
    ['a did:keri', 'did:keri:Dabc'],
    ['a malformed ck1 id', 'ck1:short'],
  ])('refuses %s before looking anything up', async (_label, id) => {
    const { controller, identityService } = makeController([]);

    await expect(controller.identity(id, newIdentityChallenge())).rejects.toBeInstanceOf(BadRequestException);
    expect(identityService.findActiveByKeyId).not.toHaveBeenCalled();
  });

  it('is closed while the ask feature is off', async () => {
    const alice = person();
    const { controller } = makeController([alice], false);

    await expect(controller.identity(alice.keyId, newIdentityChallenge())).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('is closed on a box that publishes no endpoint, since every proof names one', async () => {
    delete peersConfig.memoryEndpoint;
    const alice = person();
    const { controller } = makeController([alice]);

    await expect(controller.identity(alice.keyId, newIdentityChallenge())).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

/** A request to `path` signed by `signer`'s key set, as `PeerExchangeClient.postSigned` sends it. */
function signedRequest(
  signer: ReturnType<typeof person>,
  path: string,
  body: unknown,
  signedFor = `${ENDPOINT}${path}`,
) {
  const logger = { setContext: jest.fn(), warn: jest.fn() };
  const raw = JSON.stringify(body);
  const headers = new PeerSignatureService(new InMemoryConsumptionStore(), logger as never).signOutbound(
    { method: 'POST', targetUri: signedFor, body: raw },
    signer.signer,
  );

  return {
    method: 'POST',
    originalUrl: `/agent/v1${path}`,
    url: `/agent/v1${path}`,
    headers: {
      ...headers,
      'content-type': 'application/json',
      'content-length': String(raw.length),
      authorization: 'Bearer keri',
    },
    rawBody: raw,
  } as never;
}

/** `request` with only the signature labelled `keep` left on both headers. */
function withOnlySignature(request: never, keep: 'sig-ed' | 'sig-pq'): never {
  const r = request as { headers: Record<string, string> };
  const member = (value: string) =>
    value
      .split(', ')
      .filter((part) => part.startsWith(`${keep}=`))
      .join(', ');

  return {
    ...r,
    headers: {
      ...r.headers,
      'signature-input': member(r.headers['signature-input']),
      signature: member(r.headers.signature),
    },
  } as never;
}

describe('POST /agent/v1/invites/accept', () => {
  it('hands the body to the invite service as from the key set that signed it', async () => {
    const bob = person();
    const { controller, inviteService } = makeController();
    const body = { v: 2, keyId: bob.keyId, keys: bob.publicKeys };

    await controller.acceptInvite(signedRequest(bob, '/invites/accept', body));

    expect(inviteService.receive).toHaveBeenCalledWith(bob.keyId, body);
  });

  it('refuses a body whose keys do not hash to the signature’s keyid', async () => {
    const bob = person();
    const mallory = person();
    const { controller, inviteService } = makeController();

    await expect(
      controller.acceptInvite(
        signedRequest(bob, '/invites/accept', { v: 2, keyId: bob.keyId, keys: mallory.publicKeys }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(inviteService.receive).not.toHaveBeenCalled();
  });

  it('refuses a body that carries no keys', async () => {
    const bob = person();
    const { controller, inviteService } = makeController();

    await expect(
      controller.acceptInvite(signedRequest(bob, '/invites/accept', { v: 2, keyId: bob.keyId })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(inviteService.receive).not.toHaveBeenCalled();
  });

  it.each(['sig-ed', 'sig-pq'] as const)('refuses a request that carries only %s', async (keep) => {
    const bob = person();
    const { controller, inviteService } = makeController();
    const request = signedRequest(bob, '/invites/accept', { v: 2, keyId: bob.keyId, keys: bob.publicKeys });

    await expect(controller.acceptInvite(withOnlySignature(request, keep))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(inviteService.receive).not.toHaveBeenCalled();
  });

  it('refuses a body that was not the one signed', async () => {
    const bob = person();
    const { controller, inviteService } = makeController();
    const request = signedRequest(bob, '/invites/accept', {
      v: 2,
      keyId: bob.keyId,
      keys: bob.publicKeys,
    }) as unknown as { rawBody: string };
    request.rawBody = JSON.stringify({ v: 2, keyId: bob.keyId, keys: bob.publicKeys, other: true });

    await expect(controller.acceptInvite(request as never)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(inviteService.receive).not.toHaveBeenCalled();
  });

  it('refuses a signature made for another box’s address', async () => {
    const bob = person();
    const { controller, inviteService } = makeController();

    await expect(
      controller.acceptInvite(
        signedRequest(
          bob,
          '/invites/accept',
          { v: 2, keyId: bob.keyId, keys: bob.publicKeys },
          'https://elsewhere.example/api/agent/v1/invites/accept',
        ),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(inviteService.receive).not.toHaveBeenCalled();
  });

  it('refuses an unsigned request', async () => {
    const { controller } = makeController();

    await expect(
      controller.acceptInvite({
        method: 'POST',
        url: '/agent/v1/invites/accept',
        headers: {},
        rawBody: '{}',
      } as never),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('refuses a replay of the same signed request', async () => {
    const bob = person();
    const { controller } = makeController();
    const request = signedRequest(bob, '/invites/accept', { v: 2, keyId: bob.keyId, keys: bob.publicKeys });

    await controller.acceptInvite(request);
    await expect(controller.acceptInvite(request)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('POST /agent/v1/key-rotation and /agent/v1/unlink', () => {
  it('moves a link only on a notice signed by the old key set, carrying a proof by the new one', async () => {
    const oldKey = person();
    const newKey = person();
    const recipient = person();
    const { controller, noticeService } = makeController();
    const notice = rotationNotice({ previous: oldKey, current: newKey.signer, recipient: recipient.keyId });

    await expect(controller.keyRotation(signedRequest(oldKey, '/key-rotation', notice))).resolves.toEqual({
      ok: true,
    });
    expect(noticeService.applyRotation).toHaveBeenCalledWith(
      expect.objectContaining({
        v: 2,
        oldKeyId: oldKey.keyId,
        newKeyId: newKey.keyId,
        newKeys: newKey.publicKeys,
        recipient: recipient.keyId,
      }),
    );
  });

  it('refuses a rotation notice signed by a key set other than the old one it names', async () => {
    const oldKey = person();
    const mallory = person();
    const { controller, noticeService } = makeController();
    const notice = rotationNotice({ previous: oldKey, current: mallory.signer, recipient: person().keyId });

    // Mallory signs the request; the notice's `oldKeys` are the victim's, so they do not hash to her keyid.
    await expect(
      controller.keyRotation(signedRequest(mallory, '/key-rotation', notice)),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    // Mallory signs the request and puts her own keys in `oldKeys`, still naming the victim's id.
    await expect(
      controller.keyRotation(
        signedRequest(mallory, '/key-rotation', { ...notice, oldKeys: mallory.publicKeys }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(noticeService.applyRotation).not.toHaveBeenCalled();
  });

  it('refuses a rotation whose proof was not made by the new key set', async () => {
    const oldKey = person();
    const claimed = person();
    const { controller, noticeService } = makeController();
    const notice = rotationNotice({ previous: oldKey, current: person().signer, recipient: person().keyId });

    await expect(
      controller.keyRotation(
        signedRequest(oldKey, '/key-rotation', {
          ...notice,
          newKeyId: claimed.keyId,
          newKeys: claimed.publicKeys,
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(noticeService.applyRotation).not.toHaveBeenCalled();
  });

  it('refuses a rotation notice carrying only one signature', async () => {
    const oldKey = person();
    const { controller, noticeService } = makeController();
    const notice = rotationNotice({ previous: oldKey, current: person().signer, recipient: person().keyId });

    await expect(
      controller.keyRotation(withOnlySignature(signedRequest(oldKey, '/key-rotation', notice), 'sig-ed')),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(noticeService.applyRotation).not.toHaveBeenCalled();
  });

  it('ends the recipient’s link to whoever signed the unlink', async () => {
    const sender = person();
    const recipient = person();
    const { controller, noticeService } = makeController();

    await expect(
      controller.unlink(
        signedRequest(sender, '/unlink', { v: 2, keys: sender.publicKeys, recipient: recipient.keyId }),
      ),
    ).resolves.toEqual({ ok: true });
    expect(noticeService.applyUnlink).toHaveBeenCalledWith(sender.keyId, recipient.keyId);
  });

  it('refuses an unlink whose keys do not hash to the signature’s keyid', async () => {
    const sender = person();
    const { controller, noticeService } = makeController();

    await expect(
      controller.unlink(
        signedRequest(sender, '/unlink', { v: 2, keys: person().publicKeys, recipient: person().keyId }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(noticeService.applyUnlink).not.toHaveBeenCalled();
  });

  it('refuses an unlink carrying only the ML-DSA signature', async () => {
    const sender = person();
    const { controller, noticeService } = makeController();
    const request = signedRequest(sender, '/unlink', {
      v: 2,
      keys: sender.publicKeys,
      recipient: person().keyId,
    });

    await expect(controller.unlink(withOnlySignature(request, 'sig-pq'))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(noticeService.applyUnlink).not.toHaveBeenCalled();
  });

  it('refuses an unsigned unlink', async () => {
    const { controller, noticeService } = makeController();

    await expect(
      controller.unlink({
        method: 'POST',
        url: '/agent/v1/unlink',
        headers: {},
        rawBody: '{"v":2}',
      } as never),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(noticeService.applyUnlink).not.toHaveBeenCalled();
  });
});
