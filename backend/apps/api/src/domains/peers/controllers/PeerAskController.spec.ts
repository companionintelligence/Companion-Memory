import { generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';

import { BadRequestException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';

import { InMemoryConsumptionStore } from '@ci/domains/consumption';

import { didKeyIdFor } from '../didKeyId';
import {
  BODY_COMPONENT,
  buildSignatureBase,
  contentDigest,
  formatSignatureParams,
  type SignatureParams,
} from '../httpSignature';
import { generateKeySet, keySetHash, signWithKeySet, signerFromSeeds } from '../keySet';
import { PeerSignatureService } from '../services/PeerSignatureService';
import { peerEgressFetch } from '../urlPolicy';

import { PeerAskController } from './PeerAskController';
import { PeerSpacesController } from './PeerSpacesController';

jest.mock('../urlPolicy', () => ({ peerEgressFetch: jest.fn() }));

const peersConfig: Record<string, unknown> = {};

jest.mock('@ci/configuration', () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'peers') {
          return peersConfig;
        }

        return (jest.requireActual('@ci/configuration').default as Record<string, unknown>)[prop];
      },
    },
  ),
}));

const IDENTITY = { issuer: 'https://hub.ci.computer', subject: 'peer-sub-1' };
const ENDPOINT = 'https://us.example/agent/v1';
const BODY = {
  askId: 'abc12345',
  askerHandle: 'them',
  prompt: 'hi',
  request: { archetype: 'relationship', subject: 'X' },
};

function logger() {
  return { setContext: jest.fn(), warn: jest.fn(), log: jest.fn(), debug: jest.fn() };
}

/** An Ed25519 public JWK, as a link from before key sets recorded one. */
function ed25519Jwk(): Record<string, unknown> {
  return generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
}

/** A Portal-identity link as the controller reads it, recording an Ed25519 key or none. */
function link(publicJwk: Record<string, unknown> | null, overrides: Record<string, unknown> = {}) {
  return {
    peerHandle: 'them',
    peerIssuer: IDENTITY.issuer,
    peerSubject: IDENTITY.subject,
    peerKeyJwk: publicJwk,
    peerKeySet: null,
    ...overrides,
  };
}

/**
 * A peer's key set, and a `sign` that makes the headers its box sends for a request: the real
 * `PeerSignatureService.signOutbound`, so both the `sig-ed` and `sig-pq` members are honest. One key set
 * for every request, so a test can show the same peer refused for one target and answered for another.
 */
function keySetPeer() {
  const signer = signerFromSeeds(generateKeySet().seeds)!;

  function sign(rawBody: string | undefined, method = 'POST', targetUri = `${ENDPOINT}/ask`) {
    return new PeerSignatureService(new InMemoryConsumptionStore(), logger() as never).signOutbound(
      { method, targetUri, body: rawBody },
      signer,
    );
  }

  return { signer, keyId: signer.keyid, publicKeys: signer.publicKeys, sign };
}

/** The link an invite makes for `peer`: issuer `ck1`, its id, and the two public keys. */
function keySetLink(peer: ReturnType<typeof keySetPeer>, overrides: Record<string, unknown> = {}) {
  return {
    peerHandle: 'ck1-peer',
    peerIssuer: 'ck1',
    peerSubject: peer.keyId,
    peerKeySet: peer.publicKeys,
    peerKeyJwk: null,
    ...overrides,
  };
}

/** `headers` with only the signature labelled `keep` left on both signature headers. */
function onlySignature(headers: Record<string, string>, keep: 'sig-ed' | 'sig-pq') {
  const member = (value: string) =>
    value
      .split(', ')
      .filter((part) => part.startsWith(`${keep}=`))
      .join(', ');

  return {
    ...headers,
    'signature-input': member(headers['signature-input']),
    signature: member(headers.signature),
  };
}

/** `headers` with one base64 character of the `label` signature flipped, keeping it well-formed. */
function tamper(headers: Record<string, string>, label: 'sig-ed' | 'sig-pq') {
  const signature = headers.signature;
  const at = signature.indexOf(`${label}=:`) + label.length + 6;
  const flipped = signature[at] === 'A' ? 'B' : 'A';

  return { ...headers, signature: `${signature.slice(0, at)}${flipped}${signature.slice(at + 1)}` };
}

/**
 * Two valid signatures under ANY keyid, odd ones included. `signOutbound` only ever signs under the
 * signer's own `ck1:` id, so it cannot make these; a test that re-labels the keyid of an already signed
 * request proves nothing, because the signatures fail whatever the identity layer decides.
 */
function signPairUnder(keyid: string, rawBody: string) {
  const signer = signerFromSeeds(generateKeySet().seeds)!;
  const created = Math.floor(Date.now() / 1000);
  const shared = {
    components: ['@method', '@target-uri', BODY_COMPONENT],
    created,
    expires: created + 60,
    keyid,
    nonce: randomBytes(16).toString('base64url'),
  };
  const edParams = formatSignatureParams({ ...shared, alg: 'ed25519' });
  const pqParams = formatSignatureParams({ ...shared, alg: 'ml-dsa-65' });
  const baseFor = (rawParams: string) =>
    Buffer.from(
      buildSignatureBase({
        components: shared.components,
        method: 'POST',
        targetUri: `${ENDPOINT}/ask`,
        contentDigestHeader: contentDigest(rawBody),
        rawParams,
      }),
    );
  const sigs = signWithKeySet({ ed25519: baseFor(edParams), mlDsa65: baseFor(pqParams) }, signer);

  return {
    publicKeys: signer.publicKeys,
    headers: {
      'signature-input': `sig-ed=${edParams}, sig-pq=${pqParams}`,
      signature: `sig-ed=:${sigs.ed25519.toString('base64')}:, sig-pq=:${sigs.mlDsa65.toString('base64')}:`,
      'content-digest': contentDigest(rawBody),
    } as Record<string, string>,
  };
}

/**
 * The request a box from before key sets sends: ONE Ed25519 signature, label `ci`, under a `did:key`, a
 * `did:keri:D<x>` or a JWK thumbprint. Valid as a signature; refused as a format (ADR 005).
 */
function signSingleEd25519(spell: (jwk: Record<string, unknown>) => string, rawBody: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const keyid = spell(publicJwk);
  const created = Math.floor(Date.now() / 1000);
  const params: SignatureParams = {
    components: ['@method', '@target-uri', BODY_COMPONENT],
    created,
    expires: created + 60,
    keyid,
    alg: 'ed25519',
    nonce: randomBytes(16).toString('base64url'),
  };
  const rawParams = formatSignatureParams(params);
  const base = buildSignatureBase({
    components: params.components,
    method: 'POST',
    targetUri: `${ENDPOINT}/ask`,
    contentDigestHeader: contentDigest(rawBody),
    rawParams,
  });

  return {
    publicJwk,
    keyid,
    headers: {
      'signature-input': `ci=${rawParams}`,
      signature: `ci=:${cryptoSign(null, Buffer.from(base), privateKey).toString('base64')}:`,
      'content-digest': contentDigest(rawBody),
    } as Record<string, string>,
  };
}

const asDidKey = (jwk: Record<string, unknown>) => didKeyIdFor(jwk) as string;
const asDidKeri = (jwk: Record<string, unknown>) => `did:keri:D${jwk.x as string}`;

/** A `findActiveByKeySetId` that answers the way `PeerLinkService`'s query does: live `ck1` links naming the id. */
function lookupLike(links: Array<Record<string, unknown>>) {
  return jest.fn(async (keyId: string) =>
    links.filter((candidate) => candidate.peerIssuer === 'ck1' && candidate.peerSubject === keyId),
  );
}

/**
 * Unless a test passes its own lookup, `findActiveByKeySetId` answers every keyid with every link: most
 * tests here are about which of the links found may answer. Which links a keyid finds is covered through
 * {@link lookupLike}, and against the real query in PeerLinkService's specs.
 */
function makeController(
  links: unknown[] = [],
  askEnabled = true,
  findActiveByKeySetId: jest.Mock = jest.fn().mockResolvedValue(links),
) {
  const portalTokenVerifier = { verifyClaims: jest.fn().mockResolvedValue(IDENTITY) };
  const peerAskService = {
    handle: jest.fn().mockResolvedValue({ askId: 'abc12345', status: 'pending' }),
    result: jest.fn().mockResolvedValue({ askId: 'abc12345', status: 'pending' }),
  };
  // Answers the way `PeerLinkService.findActiveByPeerIdentity` does: the links naming that issuer and subject.
  const findActiveByPeerIdentity = jest.fn(async (issuer: string, subject: string) =>
    (links as Array<Record<string, unknown>>).filter(
      (candidate) => candidate.peerIssuer === issuer && candidate.peerSubject === subject,
    ),
  );
  const peerLinkService = { findActiveByKeySetId, findActiveByPeerIdentity };
  const rateLimitService = { consume: jest.fn(), consumePoll: jest.fn() };
  const featureService = { isFeatureEnabled: jest.fn().mockResolvedValue(askEnabled) };
  const signatureService = new PeerSignatureService(new InMemoryConsumptionStore(), logger() as never);

  const controller = new PeerAskController(
    portalTokenVerifier as never,
    peerAskService as never,
    peerLinkService as never,
    signatureService as never,
    rateLimitService as never,
    featureService as never,
    logger() as never,
  );

  return { controller, peerAskService, peerLinkService, portalTokenVerifier, featureService };
}

function request(headers: Record<string, string>, rawBody?: string, url = '/agent/v1/ask', method = 'POST') {
  return { method, originalUrl: url, url, headers, rawBody } as never;
}

beforeEach(() => {
  for (const key of Object.keys(peersConfig)) {
    delete peersConfig[key];
  }

  peersConfig.audience = 'ci-server-us';
  peersConfig.memoryEndpoint = ENDPOINT;
});

describe('PeerAskController — signatures not required', () => {
  it('accepts an unsigned request, without looking up any key', async () => {
    const { controller, peerAskService, peerLinkService } = makeController();

    await controller.ask('Bearer t', request({}, JSON.stringify(BODY)));

    expect(peerAskService.handle).toHaveBeenCalledTimes(1);
    expect(peerLinkService.findActiveByKeySetId).not.toHaveBeenCalled();
  });

  it('still VERIFIES a signature that is offered', async () => {
    // Honouring an offered signature before requiring one is what lets an
    // operator confirm both sides interoperate before flipping the switch. A
    // broken signature must fail here, or the rollout proves nothing.
    const raw = JSON.stringify(BODY);
    const peer = keySetPeer();
    const { controller, peerAskService } = makeController([keySetLink(peer)]);

    await expect(
      controller.ask(undefined, request({ ...peer.sign(raw), 'content-digest': 'sha-256=:bogus:' }, raw)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(peerAskService.handle).not.toHaveBeenCalled();
  });

  it('refuses a signed request whose raw bytes were not kept', async () => {
    // The signatures cover a Content-Digest, but no bytes were kept for the request, so the digest is
    // checked against an empty body and fails. It is refused like every other signature failure, and the
    // body is never read. A token-less key-set ask has nothing else to authenticate it.
    const peer = keySetPeer();
    const { controller, peerAskService } = makeController([keySetLink(peer)]);

    await expect(
      controller.ask(undefined, request(peer.sign(JSON.stringify(BODY)), undefined)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(peerAskService.handle).not.toHaveBeenCalled();
  });

  it('refuses an unsigned request from a peer whose link records a key, on both routes', async () => {
    // That peer's box signed every call, so an unsigned request naming it is a token without the key: a
    // leaked or replayed token. It is refused even with the box-wide switch off.
    const { controller, peerAskService } = makeController([link(ed25519Jwk())]);

    await expect(controller.ask('Bearer t', request({}, JSON.stringify(BODY)))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      controller.result('Bearer t', request({}, undefined, '/agent/v1/ask/abc12345', 'GET'), 'abc12345'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(peerAskService.handle).not.toHaveBeenCalled();
    expect(peerAskService.result).not.toHaveBeenCalled();
  });

  it('accepts a signed request from a key-set peer', async () => {
    const raw = JSON.stringify(BODY);
    const peer = keySetPeer();
    const { controller, peerAskService } = makeController([keySetLink(peer)]);

    await controller.ask(undefined, request(peer.sign(raw), raw));

    expect(peerAskService.handle).toHaveBeenCalledTimes(1);
  });

  it('accepts an unsigned request from a peer whose link records no key', async () => {
    const { controller, peerAskService } = makeController([link(null)]);

    await controller.ask('Bearer t', request({}, JSON.stringify(BODY)));

    expect(peerAskService.handle).toHaveBeenCalledTimes(1);
  });

  it("is not tripped by another peer's key: only links naming the token's identity count", async () => {
    const { controller, peerAskService } = makeController([
      link(null),
      link(ed25519Jwk(), { peerHandle: 'someone-else', peerSubject: 'peer-sub-2' }),
    ]);

    await controller.ask('Bearer t', request({}, JSON.stringify(BODY)));

    expect(peerAskService.handle).toHaveBeenCalledTimes(1);
  });

  it('refuses when any of several household links for that peer records a key', async () => {
    const { controller } = makeController([
      link(null),
      link(ed25519Jwk(), { peerHandle: 'them-for-another-member' }),
    ]);

    await expect(controller.ask('Bearer t', request({}, JSON.stringify(BODY)))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('answers Malformed ask to an unsigned request whose body is not JSON', async () => {
    const { controller, peerAskService } = makeController();

    for (const rawBody of [undefined, 'askId=abc12345&request%5Barchetype%5D=relationship']) {
      const attempt = controller.ask('Bearer t', request({}, rawBody));

      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      await expect(attempt).rejects.toThrow('Malformed ask');
    }

    expect(peerAskService.handle).not.toHaveBeenCalled();
  });
});

describe('PeerAskController — signatures required', () => {
  beforeEach(() => {
    peersConfig.requireHttpSignature = true;
  });

  it('refuses an unsigned request', async () => {
    const { controller, peerAskService } = makeController();

    await expect(controller.ask('Bearer t', request({}))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(peerAskService.handle).not.toHaveBeenCalled();
  });

  describe('a key-set peer: no Portal token, a ck1: keyid', () => {
    it('limits scanned Places to requests signed for this endpoint and exact body', async () => {
      const raw = JSON.stringify({ action: 'list' });
      const path = '/agent/v1/scanned-places';
      const peer = keySetPeer();
      const { controller } = makeController([keySetLink(peer)]);
      const query = jest.fn().mockResolvedValue([]);
      Object.assign(controller, { spaceDatabase: { query } });
      const headers = peer.sign(raw, 'POST', ENDPOINT + '/scanned-places');
      await expect(controller.scannedPlaces(undefined, request({}, raw, path))).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(controller.scannedPlaces(undefined, request(peer.sign(raw), raw, path))).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(
        controller.scannedPlaces(
          undefined,
          request(peer.sign(raw, 'POST', ENDPOINT + '/scanned-places'), raw + ' ', path),
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(query).not.toHaveBeenCalled();
      await expect(controller.scannedPlaces(undefined, request(headers, raw, path))).resolves.toEqual({
        spaces: [],
      });
      expect(query).toHaveBeenCalledWith(expect.any(String), [peer.keyId]);
      await expect(controller.scannedPlaces(undefined, request(headers, raw, path))).rejects.toThrow(
        UnauthorizedException,
      );
      expect(query).toHaveBeenCalledTimes(1);
    });

    it('signs as the requesting account and asks a linked Memory without relaying owner fields', async () => {
      const peer = keySetPeer();
      const { controller, featureService } = makeController([keySetLink(peer)]);
      const peerId = '71c3cbb6-88d2-4845-a1a5-194ddfbf5be1';
      const id = 'fb996f55-dbd0-447b-b39e-bc875c63422e';
      const place = {
        id,
        revision: 3,
        owner: false,
        simulated: true,
        name: 'Flat',
        publishedAt: new Date().toISOString(),
      };
      const read = jest
        .fn()
        .mockResolvedValueOnce([{ ...place, secret_hash: 'omit' }])
        .mockResolvedValueOnce([
          {
            id,
            revision: 3,
            published_at: new Date(),
            scope: 'facts',
            snapshot: {
              ...place,
              version: 'v1',
              objects: [{ id: 'desk-1', label: 'Desk', observations: [], position: [1, 2, 3] }],
              sightings: [],
            },
          },
        ]);
      Object.assign(controller, { spaceDatabase: { query: read } });
      const directory = jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValue([{ memory_endpoint: ENDPOINT }]);
      const identityFor = jest.fn().mockResolvedValue({ signer: peer.signer });
      const local = new PeerSpacesController(
        { query: directory } as never,
        { identityFor } as never,
        new PeerSignatureService(new InMemoryConsumptionStore(), logger() as never),
        featureService as never,
      );
      const send = jest.mocked(peerEgressFetch);
      send.mockImplementation(async (url, init) => {
        const headers = init.headers as Record<string, string>;
        const result = await controller.scannedPlaces(
          headers.authorization,
          request(headers, init.body as string, new URL(url).pathname),
        );

        return new Response(JSON.stringify(result)) as never;
      });
      const list = { peerId, request: { action: 'list' } };
      await expect(local.query({ userId: 'other' } as never, list)).rejects.toThrow(UnauthorizedException);
      expect(directory).toHaveBeenCalledWith(expect.any(String), ['other', peerId]);
      expect(send).not.toHaveBeenCalled();
      const ctx = { userId: 'visitor' } as never;
      await expect(local.query(ctx, list)).resolves.toEqual({ spaces: [place] });
      expect(identityFor).toHaveBeenCalledWith('visitor');
      const result = await local.query(ctx, {
        peerId,
        request: { action: 'ask', id, question: { mode: 'list', revision: 3 } },
      });
      expect(result).toMatchObject({ space: id, rows: [{ id: 'desk-1', label: 'Desk' }] });
      expect(JSON.stringify(result)).not.toContain('positionM');
      expect(read).toHaveBeenLastCalledWith(expect.any(String), [peer.keyId, id]);
      send.mockResolvedValueOnce(new Response('{}', { headers: { 'content-length': '5000000' } }) as never);
      await expect(local.query(ctx, list)).rejects.toThrow('Place unavailable');
      await expect(
        local.query(ctx, {
          peerId,
          request: { action: 'ask', id, question: { mode: 'changes', revision: 3 } },
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('answers no scanned Place over a link from before key sets, or to a Portal token alone', async () => {
      const raw = JSON.stringify({ action: 'list' });
      const path = '/agent/v1/scanned-places';
      const old = signSingleEd25519(asDidKey, raw);
      const { controller } = makeController([
        { peerHandle: 'old-peer', peerIssuer: 'did:key', peerSubject: old.keyid, peerKeyJwk: old.publicJwk },
      ]);
      const query = jest.fn().mockResolvedValue([]);
      Object.assign(controller, { spaceDatabase: { query } });
      await expect(controller.scannedPlaces(undefined, request(old.headers, raw, path))).rejects.toThrow(
        UnauthorizedException,
      );
      peersConfig.requireHttpSignature = false;
      await expect(controller.scannedPlaces('Bearer t', request({}, raw, path))).rejects.toThrow(
        UnauthorizedException,
      );
      expect(query).not.toHaveBeenCalled();
    });

    it('is authenticated by both signatures, against the keys its link records', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const headers = peer.sign(raw);
      expect(headers['signature-input']).toContain(`keyid="${peer.keyId}"`);
      const { controller, peerAskService, peerLinkService, portalTokenVerifier } = makeController([
        keySetLink(peer),
      ]);

      await expect(controller.ask('Bearer keri', request(headers, raw))).resolves.toEqual({
        askId: 'abc12345',
        status: 'pending',
      });
      expect(portalTokenVerifier.verifyClaims).not.toHaveBeenCalled();
      // The link is looked up by the keyid that was SIGNED UNDER, not by anything else on the request.
      expect(peerLinkService.findActiveByKeySetId).toHaveBeenCalledWith(peer.keyId);
      expect(peerAskService.handle).toHaveBeenCalledWith(
        { issuer: 'ck1', subject: peer.keyId },
        BODY,
        expect.objectContaining({ keyThumbprint: keySetHash(peer.keyId), covered: expect.any(Array) }),
      );
    });

    it('authenticates the collect route the same way', async () => {
      const url = '/agent/v1/ask/abc12345';
      const peer = keySetPeer();
      const { controller, peerAskService } = makeController([keySetLink(peer)]);

      await controller.result(
        undefined,
        request(peer.sign(undefined, 'GET', `${ENDPOINT}/ask/abc12345`), undefined, url, 'GET'),
        'abc12345',
      );

      expect(peerAskService.result).toHaveBeenCalledWith({ issuer: 'ck1', subject: peer.keyId }, 'abc12345');

      // And an unsigned collect is refused — a second route with a weaker gate is
      // how the poll endpoint would have become the way in.
      await expect(
        controller.result('Bearer t', request({}, undefined, url, 'GET'), 'abc12345'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('verifies against the keys the LINK records, not against keys the request could name', async () => {
      // The link names the peer's id but records some other key set's keys (a row tampered with by hand).
      // The signatures are the peer's own and honest; they still fail, because the stored keys win.
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller, peerAskService } = makeController([
        keySetLink(peer, { peerKeySet: keySetPeer().publicKeys }),
      ]);

      await expect(controller.ask(undefined, request(peer.sign(raw), raw))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it('refuses a ck1 link that records no keys', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller, peerAskService } = makeController([keySetLink(peer, { peerKeySet: null })]);

      await expect(controller.ask(undefined, request(peer.sign(raw), raw))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it.each(['sig-ed', 'sig-pq'] as const)('refuses a tampered %s signature', async (label) => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller, peerAskService } = makeController([keySetLink(peer)]);

      await expect(
        controller.ask(undefined, request(tamper(peer.sign(raw), label), raw)),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it.each(['sig-ed', 'sig-pq'] as const)('refuses a request carrying only %s', async (keep) => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller, peerAskService } = makeController([keySetLink(peer)]);

      await expect(
        controller.ask(undefined, request(onlySignature(peer.sign(raw), keep), raw)),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it('refuses a body that is not the one that was signed', async () => {
      const peer = keySetPeer();
      const other = JSON.stringify({ ...BODY, prompt: 'something else' });
      const { controller, peerAskService } = makeController([keySetLink(peer)]);

      await expect(
        controller.ask(undefined, request(peer.sign(JSON.stringify(BODY)), other)),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it('refuses a key set nobody linked', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller, peerAskService } = makeController([]);

      await expect(controller.ask(undefined, request(peer.sign(raw), raw))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it('refuses a replay of the very same signed request', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const headers = peer.sign(raw);
      const { controller } = makeController([keySetLink(peer)]);

      await controller.ask(undefined, request(headers, raw));
      await expect(controller.ask(undefined, request(headers, raw))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    /**
     * `@target-uri` is a SIGNED component, so whatever this box reconstructs is
     * what the signature is checked against. Building it from `Host` would let a
     * caller pick the authority half of the string.
     */
    it('reconstructs the target from CONFIG, so a spoofed Host cannot match', async () => {
      const raw = JSON.stringify(BODY);
      // The peer signed for evil.example; the box only ever builds its own.
      const peer = keySetPeer();
      const { controller } = makeController([keySetLink(peer)]);

      await expect(
        controller.ask(
          undefined,
          request(
            { ...peer.sign(raw, 'POST', 'https://evil.example/agent/v1/ask'), host: 'evil.example' },
            raw,
          ),
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses to verify at all when no authority is published to sign against', async () => {
      delete peersConfig.memoryEndpoint;
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller } = makeController([keySetLink(peer)]);

      await expect(controller.ask(undefined, request(peer.sign(raw), raw))).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    /**
     * Only `json()` keeps the raw bytes. A form body arrives with `rawBody`
     * unset, and the honest headers copied off a JSON ask -- digest included --
     * must not verify it: whether there is a body is the transport's answer.
     */
    it('refuses honest signature headers carried on a form body', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const signed = peer.sign(raw);
      const { controller, peerAskService } = makeController([keySetLink(peer)]);
      const form = 'askId=abc12345&prompt=something+else';
      const headers = {
        ...signed,
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': String(form.length),
      };

      await expect(controller.ask(undefined, request(headers, undefined))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(peerAskService.handle).not.toHaveBeenCalled();

      // The same headers on the JSON body they were made for still verify.
      await controller.ask(
        undefined,
        request({ ...signed, 'content-length': String(Buffer.byteLength(raw)) }, raw),
      );
      expect(peerAskService.handle).toHaveBeenCalledTimes(1);
    });

    it('refuses a chunked body whose bytes were not captured, on the collect route too', async () => {
      const url = '/agent/v1/ask/abc12345';
      const peer = keySetPeer();
      const { controller } = makeController([keySetLink(peer)]);

      await expect(
        controller.result(
          undefined,
          request(
            { ...peer.sign(undefined, 'GET', `${ENDPOINT}/ask/abc12345`), 'transfer-encoding': 'chunked' },
            undefined,
            url,
            'GET',
          ),
          'abc12345',
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  /**
   * ═══ LINKS FROM BEFORE KEY SETS ANSWER NOTHING (ADR 005, decision 4) ═══
   *
   * A link that pins an Ed25519 key alone — `did:key`, `did:keri:D<x>`, or a Portal link recording a JWK —
   * is kept for its owner to see and end, but no request is answered through it: not the old
   * single-signature form, and not a key-set request either.
   */
  describe('links and requests that pin an Ed25519 key alone', () => {
    it.each([
      ['did:key', asDidKey],
      ['did:keri', asDidKeri],
    ])(
      'refuses a single Ed25519 signature under a %s keyid, through a link made for it',
      async (issuer, spell) => {
        const raw = JSON.stringify(BODY);
        const peer = signSingleEd25519(spell, raw);
        const { controller, peerAskService, peerLinkService } = makeController([
          { peerHandle: 'old-peer', peerIssuer: issuer, peerSubject: peer.keyid, peerKeyJwk: peer.publicJwk },
        ]);

        await expect(controller.ask(undefined, request(peer.headers, raw))).rejects.toBeInstanceOf(
          UnauthorizedException,
        );
        expect(peerLinkService.findActiveByKeySetId).not.toHaveBeenCalled();
        expect(peerAskService.handle).not.toHaveBeenCalled();
      },
    );

    it('refuses a single Ed25519 signature on a Portal-token ask whose link records that key', async () => {
      const raw = JSON.stringify(BODY);
      const peer = signSingleEd25519(asDidKey, raw);
      const { controller, peerAskService } = makeController([link(peer.publicJwk)]);

      await expect(controller.ask('Bearer t', request(peer.headers, raw))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it('refuses a key-set ask answered only by a did:key link naming the same ck1 string', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller, peerAskService } = makeController([
        keySetLink(peer, { peerIssuer: 'did:key', peerKeyJwk: ed25519Jwk() }),
      ]);

      await expect(controller.ask(undefined, request(peer.sign(raw), raw))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it('refuses a Portal-token ask signed by a key set, whether or not the Portal link records a key', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();

      for (const portalLink of [link(ed25519Jwk()), link(null)]) {
        const links = [portalLink];
        const { controller, peerAskService } = makeController(links, true, lookupLike(links));

        await expect(controller.ask('Bearer t', request(peer.sign(raw), raw))).rejects.toBeInstanceOf(
          UnauthorizedException,
        );
        expect(peerAskService.handle).not.toHaveBeenCalled();
      }
    });
  });

  /**
   * ═══ THE ISSUER IS PART OF THE IDENTITY, IN EVERY DIRECTION ═══
   *
   * A link answers an inbound ask only when its (issuer, subject) is the identity the ask proved. The
   * predicate is `candidate.peerIssuer === identity.issuer && candidate.peerSubject === identity.subject`
   * in `PeerAskController.assertSignature`, and each half has its own cases.
   */
  describe('the identity binding', () => {
    it('refuses when the key set belongs to a different peer than the link answers for', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller } = makeController([
        // The link records the key set, but names somebody else.
        keySetLink(peer, { peerSubject: keySetPeer().keyId, peerHandle: 'other' }),
      ]);

      await expect(controller.ask(undefined, request(peer.sign(raw), raw))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it('never answers a key-set request from a Portal link that names the ck1 string', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller, peerAskService } = makeController([
        keySetLink(peer, { peerHandle: 'portal-peer', peerIssuer: IDENTITY.issuer }),
      ]);

      await expect(controller.ask(undefined, request(peer.sign(raw), raw))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it('never answers a Portal identity from a ck1 link that names the Portal subject', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller, peerAskService } = makeController([
        keySetLink(peer, { peerSubject: IDENTITY.subject }),
      ]);

      await expect(controller.ask('Bearer t', request(peer.sign(raw), raw))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it('never verifies a Portal identity against the key set a request happens to be signed by', async () => {
      // The bearer token says this is the Portal peer; the link for that peer records NO key; the request
      // is signed by some key set. Accepting it would let anyone holding a token for that peer sign with
      // keys of their own choosing.
      const raw = JSON.stringify(BODY);
      const stranger = keySetPeer();
      const { controller, peerAskService } = makeController([link(null), keySetLink(stranger)]);

      await expect(controller.ask('Bearer t', request(stranger.sign(raw), raw))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it('does answer when the issuer AND the subject both match (the control for the cases above)', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const links = [keySetLink(peer)];
      const { controller, peerAskService } = makeController(links, true, lookupLike(links));

      await controller.ask(undefined, request(peer.sign(raw), raw));

      expect(peerAskService.handle).toHaveBeenCalledTimes(1);
    });

    it('refuses two honest signatures under any keyid that is not a ck1 id', async () => {
      const raw = JSON.stringify(BODY);
      const own = keySetPeer().keyId;
      const ed = ed25519Jwk();

      for (const odd of [
        asDidKey(ed),
        asDidKeri(ed),
        'did:keri:EAskerSovereignAID_0000000000000000000000000',
        `${own}#x`,
        own.slice(0, -1),
        'a'.repeat(43),
      ]) {
        // SIGNED under the odd keyid, with a link that names it and records the signer's keys.
        const peer = signPairUnder(odd, raw);
        const { controller, peerAskService } = makeController([
          {
            peerHandle: 'odd',
            peerIssuer: 'ck1',
            peerSubject: odd,
            peerKeySet: peer.publicKeys,
            peerKeyJwk: null,
          },
        ]);

        await expect(controller.ask(undefined, request(peer.headers, raw))).rejects.toBeInstanceOf(
          UnauthorizedException,
        );
        expect(peerAskService.handle).not.toHaveBeenCalled();
      }
    });
  });

  describe('the ask feature gates every peer route, whatever the identity', () => {
    it('is dark for a signed key-set ask while the feature is off, and asks for it by name', async () => {
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller, peerAskService, peerLinkService, featureService } = makeController(
        [keySetLink(peer)],
        false,
      );

      await expect(controller.ask(undefined, request(peer.sign(raw), raw))).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(featureService.isFeatureEnabled).toHaveBeenCalledWith('ask');
      expect(peerLinkService.findActiveByKeySetId).not.toHaveBeenCalled();
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });

    it('is dark for a Portal-token ask while the feature is off', async () => {
      const { controller, portalTokenVerifier, peerAskService } = makeController([], false);

      await expect(controller.ask('Bearer t', request({}))).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(portalTokenVerifier.verifyClaims).not.toHaveBeenCalled();
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });
  });

  describe('peers.audience belongs to the Portal-token path, not to this one', () => {
    it('serves a signed key-set ask on a box with no audience bound', async () => {
      delete peersConfig.audience;
      const raw = JSON.stringify(BODY);
      const peer = keySetPeer();
      const { controller, peerAskService } = makeController([keySetLink(peer)]);

      await controller.ask(undefined, request(peer.sign(raw), raw));

      expect(peerAskService.handle).toHaveBeenCalledTimes(1);
    });

    it('still refuses a Portal token on that box, as before', async () => {
      delete peersConfig.audience;
      const { controller, peerAskService } = makeController();

      await expect(controller.ask('Bearer t', request({}))).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(peerAskService.handle).not.toHaveBeenCalled();
    });
  });
});

describe('PeerAskController — an endpoint published behind the gateway prefix', () => {
  /** What a box behind Companion Memory's gateway gives its peers. The gateway strips `/api`. */
  const GATEWAY_ENDPOINT = 'https://us.example/api/agent/v1';

  beforeEach(() => {
    peersConfig.memoryEndpoint = GATEWAY_ENDPOINT;
    peersConfig.requireHttpSignature = true;
  });

  it('accepts a POST signed over the published base, which reaches this process as /agent/v1/ask', async () => {
    const raw = JSON.stringify(BODY);
    const peer = keySetPeer();
    const { controller, peerAskService } = makeController([keySetLink(peer)]);

    await controller.ask(
      undefined,
      request(peer.sign(raw, 'POST', `${GATEWAY_ENDPOINT}/ask`), raw, '/agent/v1/ask'),
    );

    expect(peerAskService.handle).toHaveBeenCalledTimes(1);
  });

  it('accepts a collect signed over the published base', async () => {
    const peer = keySetPeer();
    const { controller, peerAskService } = makeController([keySetLink(peer)]);

    await controller.result(
      undefined,
      request(
        peer.sign(undefined, 'GET', `${GATEWAY_ENDPOINT}/ask/abc12345`),
        undefined,
        '/agent/v1/ask/abc12345',
        'GET',
      ),
      'abc12345',
    );

    expect(peerAskService.result).toHaveBeenCalledWith({ issuer: 'ck1', subject: peer.keyId }, 'abc12345');
  });

  it('refuses a signature over the endpoint without the prefix it is published under', async () => {
    const raw = JSON.stringify(BODY);
    const peer = keySetPeer();
    const { controller, peerAskService } = makeController([keySetLink(peer)]);

    await expect(
      controller.ask(undefined, request(peer.sign(raw, 'POST', 'https://us.example/agent/v1/ask'), raw)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(peerAskService.handle).not.toHaveBeenCalled();
  });

  it('refuses a request whose path is not under /agent/v1, before any link is looked up', async () => {
    const raw = JSON.stringify(BODY);
    const peer = keySetPeer();
    const { controller, peerAskService, peerLinkService } = makeController([keySetLink(peer)]);

    await expect(
      controller.ask(
        undefined,
        request(peer.sign(raw, 'POST', `${GATEWAY_ENDPOINT}/ask`), raw, 'http://us.example/agent/v1/ask'),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(peerLinkService.findActiveByKeySetId).not.toHaveBeenCalled();
    expect(peerAskService.handle).not.toHaveBeenCalled();
  });

  it('still reads an endpoint published at the bare origin as that origin plus the path received', async () => {
    peersConfig.memoryEndpoint = 'https://us.example';
    const raw = JSON.stringify(BODY);
    const peer = keySetPeer();
    const { controller, peerAskService } = makeController([keySetLink(peer)]);

    await controller.ask(undefined, request(peer.sign(raw, 'POST', 'https://us.example/agent/v1/ask'), raw));

    expect(peerAskService.handle).toHaveBeenCalledTimes(1);
  });

  /**
   * ═══ THE SIGNED TARGET BINDS A TOKEN-LESS ASK TO THIS BOX ═══
   *
   * A key-set ask carries no Portal token, so there is no audience to check. What ties it to this box is
   * `@target-uri`: both signatures cover it, and this box rebuilds it from its own `peers.memoryEndpoint`,
   * so a signature made for another box's endpoint names a different target.
   */
  it('refuses a key-set ask signed for another box, before any ask is created', async () => {
    const raw = JSON.stringify(BODY);
    const peer = keySetPeer();
    const { controller, peerAskService } = makeController([keySetLink(peer)]);

    await expect(
      controller.ask(
        undefined,
        request(peer.sign(raw, 'POST', 'https://them.example/api/agent/v1/ask'), raw),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(peerAskService.handle).not.toHaveBeenCalled();

    // The control: the same peer and the same link, signing for this box, is answered.
    await controller.ask(undefined, request(peer.sign(raw, 'POST', `${GATEWAY_ENDPOINT}/ask`), raw));

    expect(peerAskService.handle).toHaveBeenCalledTimes(1);
  });
});
