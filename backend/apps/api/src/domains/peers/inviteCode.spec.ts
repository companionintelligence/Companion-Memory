import { generateKeyPairSync } from 'node:crypto';

import { didKeyIdFor } from './didKeyId';
import {
  cleanPersonName,
  encodeInviteCode,
  handleFromName,
  hashInviteSecret,
  isRetiredInviteCode,
  newInviteSecret,
  parseInviteCode,
  uniqueHandle,
} from './inviteCode';
import { generateKeySet } from './keySet';

const keyId = generateKeySet().keyId;
const didKey = didKeyIdFor(
  generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
) as string;

const CODE = {
  endpoint: 'https://alice.example.com/api/agent/v1',
  keyId,
  secret: newInviteSecret(),
  name: 'Alice',
};

function codeOf(fields: Record<string, unknown>, prefix = 'cmi2.'): string {
  return `${prefix}${Buffer.from(JSON.stringify(fields)).toString('base64url')}`;
}

describe('invite codes', () => {
  it('round-trips', () => {
    expect(parseInviteCode(encodeInviteCode(CODE))).toEqual(CODE);
  });

  it('tolerates whitespace a chat app adds when the code wraps', () => {
    const code = encodeInviteCode(CODE);

    expect(parseInviteCode(`  ${code.slice(0, 40)}\n${code.slice(40)} `)).toEqual(CODE);
  });

  it('starts with cmi2. and stays well under the 2,000-character limit', () => {
    const code = encodeInviteCode({ ...CODE, name: 'x'.repeat(80) });

    expect(code.startsWith('cmi2.')).toBe(true);
    expect(code.length).toBeLessThan(400);
  });

  it.each([
    ['another prefix', `cmi3.${encodeInviteCode(CODE).slice(5)}`],
    ['not base64url', 'cmi2.!!!'],
    ['not JSON', `cmi2.${Buffer.from('nope').toString('base64url')}`],
    ['an http address', codeOf({ e: 'http://alice.example.com/agent/v1', k: keyId, s: CODE.secret, n: 'A' })],
    ['no address', codeOf({ k: keyId, s: CODE.secret, n: 'A' })],
    [
      'a key that is not a key set id',
      codeOf({ e: CODE.endpoint, k: 'did:web:alice', s: CODE.secret, n: 'A' }),
    ],
    ['a did:key in place of a key set id', codeOf({ e: CODE.endpoint, k: didKey, s: CODE.secret, n: 'A' })],
    ['a short secret', codeOf({ e: CODE.endpoint, k: keyId, s: 'abc', n: 'A' })],
    ['a name of hidden characters only', codeOf({ e: CODE.endpoint, k: keyId, s: CODE.secret, n: '​‍' })],
    ['an enormous code', `cmi2.${'a'.repeat(3000)}`],
  ])('refuses %s', (_label, raw) => {
    expect(parseInviteCode(raw)).toBeNull();
  });

  it('refuses a code from before key sets, and says it is one', () => {
    const old = codeOf({ e: CODE.endpoint, k: didKey, s: CODE.secret, n: 'A' }, 'cmi1.');

    expect(parseInviteCode(old)).toBeNull();
    expect(isRetiredInviteCode(` ${old}`)).toBe(true);
    expect(isRetiredInviteCode(encodeInviteCode(CODE))).toBe(false);
  });

  it('strips hidden characters from the name rather than showing them', () => {
    const parsed = parseInviteCode(codeOf({ e: CODE.endpoint, k: keyId, s: CODE.secret, n: 'Al​ice‮' }));

    expect(parsed?.name).toBe('Alice');
  });

  it('stores a hash that is not the secret', () => {
    const secret = newInviteSecret();

    expect(hashInviteSecret(secret)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hashInviteSecret(secret)).not.toBe(secret);
  });
});

describe('handles from names', () => {
  it.each([
    ['Alice Example', 'alice-example'],
    ['Zoë  Ångström', 'zoe-angstrom'],
    ['   ', 'peer'],
    ['李雷', 'peer'],
    ['a'.repeat(50), 'a'.repeat(32)],
  ])('%j → %j', (name, handle) => {
    expect(handleFromName(name)).toBe(handle);
  });

  it('finds the first free one', () => {
    expect(uniqueHandle('dana', new Set())).toBe('dana');
    expect(uniqueHandle('dana', new Set(['dana', 'dana-2']))).toBe('dana-3');
  });

  it('cleans names, and refuses empty ones', () => {
    expect(cleanPersonName('  Bob\n Smith ')).toBe('Bob Smith');
    expect(cleanPersonName('')).toBeNull();
    expect(cleanPersonName(42)).toBeNull();
  });
});
