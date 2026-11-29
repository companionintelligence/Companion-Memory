import { defaultMemoryName, parseSelfHostedAddress, scopeOfOrigin } from './selfHostedAddress';

const PORTAL = 'https://hub.ci.computer';

const parse = (value: string, portal = PORTAL) => parseSelfHostedAddress(value, portal);

describe('self-hosted address rules', () => {
  it.each([
    ['https://memory.example.com', 'https://memory.example.com'],
    ['https://memory.example.com/', 'https://memory.example.com'],
    ['  HTTPS://Memory.Example.COM:443  ', 'https://memory.example.com'],
    ['https://memory.example.com:8443', 'https://memory.example.com:8443'],
    ['https://box.tail1234.ts.net', 'https://box.tail1234.ts.net'],
    ['https://nas.local', 'https://nas.local'],
    // A lookalike of a Companion zone is somebody else's domain.
    ['https://notci.computer', 'https://notci.computer'],
    ['https://ci.computer.example.com', 'https://ci.computer.example.com'],
  ])('accepts %s as a network address', (value, origin) => {
    expect(parse(value)).toEqual({ ok: true, address: { origin, scope: 'network' } });
  });

  it.each([
    ['http://127.0.0.1:8642', 'http://127.0.0.1:8642'],
    ['http://localhost:8642/', 'http://localhost:8642'],
    ['http://[::1]:8642', 'http://[::1]:8642'],
    ['https://localhost', 'https://localhost'],
    ['https://127.0.0.1', 'https://127.0.0.1'],
    ['http://LocalHost', 'http://localhost'],
    // Another spelling of 127.0.0.1 is kept as 127.0.0.1.
    ['http://127.1:8642', 'http://127.0.0.1:8642'],
    ['https://memory.localhost', 'https://memory.localhost'],
  ])('accepts %s as this computer', (value, origin) => {
    expect(parse(value)).toEqual({ ok: true, address: { origin, scope: 'this-computer' } });
  });

  it.each([
    '',
    '   ',
    'memory.example.com',
    'ftp://memory.example.com',
    'companion://auth/callback',
    'https://user@memory.example.com',
    'https://user:password@memory.example.com',
    'https://memory.example.com/memory',
    'https://memory.example.com/api/',
    'https://memory.example.com?x=1',
    'https://memory.example.com/?',
    'https://memory.example.com/#',
    'https://memory.example.com#settings',
    // Plain http only for the computer itself.
    'http://memory.example.com',
    'http://192.168.1.20:8642',
    'http://box.local',
    // IP addresses only for the computer itself.
    'https://192.168.1.20',
    'https://10.0.0.1',
    'https://100.64.1.2',
    'https://0.0.0.0',
    'https://[fd00::1]',
    'https://[::ffff:127.0.0.1]',
    'http://127.0.0.2',
    'http://memory.localhost',
    // Not a host name.
    'https://my_box.example.com',
    'https://box.example.com.',
    'https://-box.example.com',
    // Companion's own hosts and zones.
    'https://hub.ci.computer',
    'https://ci.computer',
    'https://apps.ci.computer',
    'https://ci-memory-acme.companionintelligence.com',
    'https://companionintel.com',
    `https://${'a'.repeat(2100)}.example.com`,
  ])('refuses %s', (value) => {
    const result = parse(value);

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toEqual(expect.any(String));
  });

  it("refuses the Portal's own host, whatever it is", () => {
    expect(parse('https://portal.example.net', 'https://portal.example.net').ok).toBe(false);
    expect(parse('https://sub.portal.example.net', 'https://portal.example.net').ok).toBe(false);
    expect(parse('https://other.example.net', 'https://portal.example.net').ok).toBe(true);
  });

  it('still accepts this computer when the Portal is a local one', () => {
    expect(parse('http://localhost:8642', 'http://localhost:8506').ok).toBe(true);
  });

  it('reads the scope back from a stored origin', () => {
    expect(scopeOfOrigin('http://127.0.0.1:8642')).toBe('this-computer');
    expect(scopeOfOrigin('https://memory.localhost')).toBe('this-computer');
    expect(scopeOfOrigin('https://memory.example.com')).toBe('network');
  });

  it('names a Memory by its host, or as this computer', () => {
    expect(defaultMemoryName({ origin: 'https://memory.example.com', scope: 'network' })).toBe(
      'memory.example.com',
    );
    expect(defaultMemoryName({ origin: 'http://127.0.0.1:8642', scope: 'this-computer' })).toBe(
      'Memory on this computer',
    );
    expect(
      defaultMemoryName({ origin: `https://${'a'.repeat(100)}.example.com`, scope: 'network' }),
    ).toHaveLength(80);
  });
});
