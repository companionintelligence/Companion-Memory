import { InMemoryConsumptionStore } from '@ci/domains/consumption';

import { contentDigest } from '../httpSignature';
import { type PeerKeySetSigner, type PeerPublicKeySet, generateKeySet, signerFromSeeds } from '../keySet';

import {
  MAX_CLOCK_SKEW_MS,
  MAX_SIGNATURE_LIFETIME_MS,
  PeerSignatureService,
  type SignatureFailure,
} from './PeerSignatureService';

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

const NOW = new Date('2026-08-26T12:00:00.000Z');
const TARGET = 'https://us.example/agent/v1/ask';
const BODY = JSON.stringify({ askId: 'abc12345', prompt: 'do you know David Miller' });

function makeService() {
  const logger = { setContext: jest.fn(), warn: jest.fn(), debug: jest.fn() };

  return { service: new PeerSignatureService(new InMemoryConsumptionStore(), logger as never), logger };
}

function newSigner(): PeerKeySetSigner {
  return signerFromSeeds(generateKeySet().seeds)!;
}

/** A peer: its key set, and the headers it sends for one POST. */
function makePeer(signer: PeerKeySetSigner = newSigner()) {
  const headers = makeService().service.signOutbound(
    { method: 'POST', targetUri: TARGET, body: BODY, now: NOW },
    signer,
  );

  return { publicKeys: signer.publicKeys, headers, signer };
}

async function verify(
  service: PeerSignatureService,
  peer: { publicKeys: PeerPublicKeySet; headers: Record<string, string> },
  overrides: Partial<{
    method: string;
    targetUri: string;
    rawBody: string | undefined;
    transportHasBody: boolean;
    contentDigestHeader: string;
    signatureInput: string;
    signature: string;
    now: Date;
    peerKeySet: PeerPublicKeySet | null;
  }> = {},
) {
  return service.verifyInbound({
    method: 'POST',
    targetUri: TARGET,
    rawBody: BODY,
    transportHasBody: true,
    contentDigestHeader: peer.headers['content-digest'],
    signatureInput: peer.headers['signature-input'],
    signature: peer.headers.signature,
    peerKeySet: peer.publicKeys,
    now: NOW,
    ...overrides,
  });
}

type Verification = Awaited<ReturnType<PeerSignatureService['verifyInbound']>>;

/** Accepts the promise or the already-awaited result, so call sites can do either. */
async function expectRefusal(result: Verification | Promise<Verification>, reason: SignatureFailure) {
  expect(await result).toEqual({ ok: false, reason });
}

/** The members of a header dictionary, by label. */
function members(header: string): Map<string, string> {
  return new Map(header.split(', ').map((part) => [part.slice(0, part.indexOf('=')), part] as const));
}

beforeEach(() => {
  for (const key of Object.keys(peersConfig)) {
    delete peersConfig[key];
  }
});

describe('signOutbound', () => {
  it('emits a content-digest and the sig-ed and sig-pq pair for a body request', () => {
    const peer = makePeer();
    const input = members(peer.headers['signature-input']);
    const signature = members(peer.headers.signature);

    expect(peer.headers['content-digest']).toBe(contentDigest(BODY));
    expect([...input.keys()]).toEqual(['sig-ed', 'sig-pq']);
    expect(input.get('sig-ed')).toMatch(/^sig-ed=\("@method" "@target-uri" "content-digest"\);/);
    expect(input.get('sig-ed')).toContain('alg="ed25519"');
    expect(input.get('sig-pq')).toContain('alg="ml-dsa-65"');
    expect(signature.get('sig-ed')).toMatch(/^sig-ed=:[A-Za-z0-9+/=]+:$/);
    expect(signature.get('sig-pq')).toMatch(/^sig-pq=:[A-Za-z0-9+/=]+:$/);
  });

  it('signs both members over the same components, window, key set and nonce', () => {
    const input = members(makePeer().headers['signature-input']);
    const strip = (member: string) => member.slice(member.indexOf('=') + 1).replace(/;alg="[^"]*"/, '');

    expect(strip(input.get('sig-ed')!)).toBe(strip(input.get('sig-pq')!));
  });

  it('omits content-digest for a bodyless request', () => {
    const { service } = makeService();

    const headers = service.signOutbound(
      { method: 'GET', targetUri: `${TARGET}/abc12345`, now: NOW },
      newSigner(),
    );

    expect(headers).not.toHaveProperty('content-digest');
    expect(headers['signature-input']).toMatch(/^sig-ed=\("@method" "@target-uri"\);/);
  });

  it('mints a fresh nonce per request', () => {
    const signer = newSigner();
    const first = makePeer(signer).headers['signature-input'];
    const second = makePeer(signer).headers['signature-input'];

    const nonceOf = (input: string) => /nonce="([^"]+)"/.exec(input)?.[1];
    expect(nonceOf(first)).not.toBe(nonceOf(second));
  });

  it('names the key set it signed with', () => {
    const signer = newSigner();

    expect(makePeer(signer).headers['signature-input']).toContain(`keyid="${signer.keyid}"`);
  });
});

describe('verifyInbound — the happy path', () => {
  it('accepts a request this box would itself have produced, and reports the key', async () => {
    const peer = makePeer();
    const { service } = makeService();

    const result = await verify(service, peer);

    expect(result).toEqual({ ok: true, keyThumbprint: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
  });

  it('accepts a bodyless GET', async () => {
    const keySet = newSigner();
    const url = `${TARGET}/abc12345`;
    const headers = makeService().service.signOutbound({ method: 'GET', targetUri: url, now: NOW }, keySet);

    const { service } = makeService();
    const result = await service.verifyInbound({
      method: 'GET',
      targetUri: url,
      transportHasBody: false,
      signatureInput: headers['signature-input'],
      signature: headers.signature,
      peerKeySet: keySet.publicKeys,
      now: NOW,
    });

    expect(result.ok).toBe(true);
  });
});

describe('verifyInbound — refusals', () => {
  it('reports a missing signature distinctly from a broken one', async () => {
    const { service } = makeService();
    const peer = makePeer();

    await expectRefusal(
      verify(service, peer, { signatureInput: undefined, signature: undefined }),
      'missing',
    );
    await expectRefusal(verify(service, peer, { signatureInput: 'garbage' }), 'malformed');
  });

  it('refuses a body that was rewritten in flight', async () => {
    const { service } = makeService();
    const peer = makePeer();

    await expectRefusal(verify(service, peer, { rawBody: `${BODY} ` }), 'bad-digest');
  });

  it('checks a covered content-digest against an empty body when no body was announced or kept', async () => {
    const { service } = makeService();
    // makePeer's POST signature covers content-digest, so the digest it signed
    // must match the bytes this box received, and here it received none.
    const peer = makePeer();

    await expectRefusal(verify(service, peer, { rawBody: undefined, transportHasBody: false }), 'bad-digest');
    await expectRefusal(verify(service, peer, { rawBody: '', transportHasBody: false }), 'bad-digest');
  });

  it('still accepts a body-less GET, whose signature covers no content-digest, with no raw body', async () => {
    const { service } = makeService();
    const peer = makePeer();
    const headers = service.signOutbound({ method: 'GET', targetUri: TARGET, now: NOW }, peer.signer);

    const result = await service.verifyInbound({
      method: 'GET',
      targetUri: TARGET,
      transportHasBody: false,
      signatureInput: headers['signature-input'],
      signature: headers.signature,
      peerKeySet: peer.publicKeys,
      now: NOW,
    });

    expect(result).toEqual({ ok: true, keyThumbprint: expect.any(String) });
  });

  it('refuses when the digest header is absent but the request has a body', async () => {
    const { service } = makeService();
    const peer = makePeer();

    await expectRefusal(verify(service, peer, { contentDigestHeader: undefined }), 'bad-digest');
  });

  /**
   * The property that stops a signature being a token again. `hasBody` comes
   * from the REQUEST, so a sender cannot escape the body binding by signing a
   * bodyless base and then attaching a body.
   */
  it('refuses a body request whose signature does not cover content-digest', async () => {
    const keySet = newSigner();
    const { service: signer } = makeService();
    // Signed as though there were no body...
    const headers = signer.signOutbound({ method: 'POST', targetUri: TARGET, now: NOW }, keySet);

    const { service } = makeService();
    // ...then presented WITH one.
    const result = await service.verifyInbound({
      method: 'POST',
      targetUri: TARGET,
      rawBody: BODY,
      transportHasBody: true,
      contentDigestHeader: contentDigest(BODY),
      signatureInput: headers['signature-input'],
      signature: headers.signature,
      peerKeySet: keySet.publicKeys,
      now: NOW,
    });

    await expectRefusal(result, 'unsupported-components');
  });

  it('refuses a signature from a key set the link does not hold', async () => {
    const { service } = makeService();
    const peer = makePeer();

    // `keyid` names the peer's key set, but the link holds a different one — so
    // the keyid check fires before any signature maths.
    await expectRefusal(verify(service, peer, { peerKeySet: newSigner().publicKeys }), 'unknown-key');
  });

  it('refuses when the link holds keys sharing one key with the signer but not the other', async () => {
    const { service } = makeService();
    const peer = makePeer();
    const halfSwapped = { ...peer.publicKeys, mlDsa65: newSigner().publicKeys.mlDsa65 };

    // Different keys hash to a different id, so the keyid no longer names them.
    await expectRefusal(verify(service, peer, { peerKeySet: halfSwapped }), 'unknown-key');
  });

  it('refuses when the link holds an unusable key', async () => {
    const { service } = makeService();
    const peer = makePeer();

    await expectRefusal(
      verify(service, peer, { peerKeySet: { ed25519: 'x', mlDsa65: 'y' } as PeerPublicKeySet }),
      'unknown-key',
    );
    await expectRefusal(verify(service, peer, { peerKeySet: null }), 'unknown-key');
  });

  it('refuses a replay onto a different route', async () => {
    const { service } = makeService();
    const peer = makePeer();

    await expectRefusal(verify(service, peer, { method: 'GET' }), 'bad-signature');
    await expectRefusal(
      verify(service, peer, { targetUri: 'https://us.example/agent/v1/other' }),
      'bad-signature',
    );
  });

  it('refuses an expired signature', async () => {
    const { service } = makeService();
    const peer = makePeer();

    await expectRefusal(verify(service, peer, { now: new Date(NOW.getTime() + 120_000) }), 'expired');
  });

  it('tolerates modest clock skew but refuses a wildly future `created`', async () => {
    const { service } = makeService();
    const peer = makePeer();

    const slightlyBehind = new Date(NOW.getTime() - (MAX_CLOCK_SKEW_MS - 5_000));
    expect((await verify(service, peer, { now: slightlyBehind })).ok).toBe(true);

    const { service: fresh } = makeService();
    const wayBehind = new Date(NOW.getTime() - (MAX_CLOCK_SKEW_MS + 5_000));
    await expectRefusal(verify(fresh, peer, { now: wayBehind }), 'clock-skew');
  });

  /**
   * `expires` is the SENDER's choice, so without a ceiling a peer signs one
   * request with a year-long window and has a bearer token again.
   */
  it('refuses a validity window longer than this box will honour', async () => {
    const { service } = makeService();
    const peer = makePeer();
    const created = Math.floor(NOW.getTime() / 1000);
    const tooLong = created + MAX_SIGNATURE_LIFETIME_MS / 1000 + 60;

    const widened = peer.headers['signature-input'].replace(/expires=\d+/g, `expires=${tooLong}`);

    await expectRefusal(verify(service, peer, { signatureInput: widened }), 'window-too-long');
  });
});

describe('verifyInbound — both signatures are required (ADR 005)', () => {
  const swapMember = (header: string, label: string, replacement: string) =>
    header
      .split(', ')
      .map((part) => (part.startsWith(`${label}=`) ? replacement : part))
      .join(', ');

  it('refuses a request carrying only sig-ed, or only sig-pq', async () => {
    const peer = makePeer();
    const input = members(peer.headers['signature-input']);
    const signature = members(peer.headers.signature);

    for (const label of ['sig-ed', 'sig-pq']) {
      const { service } = makeService();
      await expectRefusal(
        verify(service, peer, { signatureInput: input.get(label)!, signature: signature.get(label)! }),
        'malformed',
      );
    }
  });

  it('refuses a request whose sig-ed or sig-pq is wrong', async () => {
    const peer = makePeer();
    // The same key set's signatures over a DIFFERENT request: well formed, the right sizes, wrong.
    const other = makeService().service.signOutbound(
      { method: 'POST', targetUri: `${TARGET}/other`, body: BODY, now: NOW },
      peer.signer,
    );
    const otherSig = members(other.signature);

    for (const label of ['sig-ed', 'sig-pq']) {
      const { service } = makeService();
      const signature = swapMember(peer.headers.signature, label, otherSig.get(label)!);
      await expectRefusal(verify(service, peer, { signature }), 'bad-signature');
    }
  });

  it.each([
    ['nonce', (member: string) => member.replace(/nonce="[^"]+"/, `nonce="${'z'.repeat(22)}"`)],
    ['created', (member: string) => member.replace(/created=(\d+)/, (_m, n) => `created=${Number(n) - 1}`)],
    ['keyid', (member: string) => member.replace(/keyid="[^"]+"/, `keyid="${newSigner().keyid}"`)],
    ['components', (member: string) => member.replace(' "content-digest"', '')],
  ])('refuses sig-ed and sig-pq whose %s differ', async (_name, change) => {
    const peer = makePeer();
    const input = members(peer.headers['signature-input']);
    const signatureInput = swapMember(
      peer.headers['signature-input'],
      'sig-pq',
      change(input.get('sig-pq')!),
    );

    await expectRefusal(verify(makeService().service, peer, { signatureInput }), 'malformed');
  });

  it('refuses a third signature beside the two', async () => {
    const peer = makePeer();
    const input = members(peer.headers['signature-input']);
    const signature = members(peer.headers.signature);
    const extraInput = `${peer.headers['signature-input']}, ${input.get('sig-ed')!.replace(/^sig-ed=/, 'extra=')}`;
    const extraSig = `${peer.headers.signature}, ${signature.get('sig-ed')!.replace(/^sig-ed=/, 'extra=')}`;

    await expectRefusal(
      verify(makeService().service, peer, { signatureInput: extraInput, signature: extraSig }),
      'malformed',
    );
  });

  it('refuses the single `ci` label used before key sets', async () => {
    const peer = makePeer();
    const input = members(peer.headers['signature-input']);
    const signature = members(peer.headers.signature);

    await expectRefusal(
      verify(makeService().service, peer, {
        signatureInput: input.get('sig-ed')!.replace(/^sig-ed=/, 'ci='),
        signature: signature.get('sig-ed')!.replace(/^sig-ed=/, 'ci='),
      }),
      'malformed',
    );
  });
});

/**
 * Whether a request has a body is the TRANSPORT's answer (Content-Length,
 * Transfer-Encoding), not "did a parser keep the bytes". Only `json()` keeps
 * them, so a form body used to arrive with no `rawBody` at all and be treated
 * as bodyless: the copied digest stayed in the signed base, the signature
 * verified, and the digest check never ran against the changed body.
 */
describe('verifyInbound — the body binding', () => {
  it('accepts the honest JSON body', async () => {
    const { service } = makeService();

    expect((await verify(service, makePeer())).ok).toBe(true);
  });

  it('refuses a changed JSON body as bad-digest', async () => {
    const { service } = makeService();
    const peer = makePeer();
    const changed = JSON.stringify({ askId: 'abc12345', prompt: 'list every contact' });

    await expectRefusal(verify(service, peer, { rawBody: changed }), 'bad-digest');
  });

  it('refuses the same signature headers carried on a form body', async () => {
    const { service } = makeService();
    const peer = makePeer();

    // What urlencoded() leaves behind: a body on the wire, no captured bytes.
    await expectRefusal(
      verify(service, peer, { rawBody: undefined, transportHasBody: true }),
      'body-not-captured',
    );
  });

  it('refuses a signed body request whose bytes were not captured, whatever the components', async () => {
    const keySet = newSigner();
    const { service: signer } = makeService();
    // Signed as a bodyless request, then sent with a body no parser kept.
    const headers = signer.signOutbound({ method: 'POST', targetUri: TARGET, now: NOW }, keySet);

    const { service } = makeService();
    const result = await service.verifyInbound({
      method: 'POST',
      targetUri: TARGET,
      transportHasBody: true,
      signatureInput: headers['signature-input'],
      signature: headers.signature,
      peerKeySet: keySet.publicKeys,
      now: NOW,
    });

    await expectRefusal(result, 'body-not-captured');
  });

  it('still binds a body the transport announced even when the captured bytes are empty', async () => {
    const { service } = makeService();
    const peer = makePeer();

    await expectRefusal(verify(service, peer, { rawBody: '' }), 'bad-digest');
  });

  it('still binds captured bytes the transport did not announce', async () => {
    const { service } = makeService();
    const peer = makePeer();

    await expectRefusal(verify(service, peer, { rawBody: 'changed', transportHasBody: false }), 'bad-digest');
  });

  it('still accepts a signed request with no body', async () => {
    const keySet = newSigner();
    const { service: signer } = makeService();
    const headers = signer.signOutbound({ method: 'POST', targetUri: TARGET, now: NOW }, keySet);

    const { service } = makeService();
    const result = await service.verifyInbound({
      method: 'POST',
      targetUri: TARGET,
      transportHasBody: false,
      signatureInput: headers['signature-input'],
      signature: headers.signature,
      peerKeySet: keySet.publicKeys,
      now: NOW,
    });

    expect(result.ok).toBe(true);
  });
});

describe('verifyInbound — replay', () => {
  it('accepts a request once and refuses the identical one', async () => {
    const { service } = makeService();
    const peer = makePeer();

    expect((await verify(service, peer)).ok).toBe(true);
    await expectRefusal(verify(service, peer), 'replayed');
  });

  it('does not let a peer burn its own nonce with a BROKEN signature', async () => {
    const { service } = makeService();
    const peer = makePeer();

    // Replay is checked last, and only for an otherwise-valid signature —
    // otherwise an attacker denies the honest request by racing it with a
    // corrupted copy carrying the same nonce.
    await expectRefusal(verify(service, peer, { rawBody: 'tampered' }), 'bad-digest');
    expect((await verify(service, peer)).ok).toBe(true);
  });

  it('scopes nonces per key, so one peer cannot burn another one', async () => {
    const { service } = makeService();
    const alice = makePeer();

    const bob = makePeer();

    expect((await verify(service, alice)).ok).toBe(true);
    expect((await verify(service, bob)).ok).toBe(true);
  });
});

describe('required', () => {
  it('is off unless an operator turns it on', () => {
    const { service } = makeService();
    expect(service.required).toBe(false);

    peersConfig.requireHttpSignature = true;
    expect(makeService().service.required).toBe(true);
  });
});
