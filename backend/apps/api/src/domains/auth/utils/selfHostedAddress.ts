import { isIP } from 'node:net';

/**
 * Which addresses a Memory can be added to a Companion account by. CI-Portal holds the other half
 * and enforces the same rules; the apps check them again before using an address.
 *
 * Only the origin is kept (`scheme://host[:port]`). A network address is `https` with a host name.
 * Plain `http`, or an IP address, is accepted only for the computer itself (`localhost`,
 * `127.0.0.1`, `[::1]`). Those, and `https` on a `.localhost` name, are marked "this computer":
 * nothing else can reach them.
 */
export type SelfHostedScope = 'network' | 'this-computer';

export interface SelfHostedAddress {
  /** `scheme://host[:port]`, as `URL.origin` writes it: lower-case, no default port. */
  origin: string;
  scope: SelfHostedScope;
}

export type SelfHostedAddressResult =
  { ok: true; address: SelfHostedAddress } | { ok: false; reason: string };

/** The computer itself, as `URL.hostname` writes it: the only hosts plain `http` may name. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** One label of a host name: letters, digits and inner hyphens. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The zones Companion publishes under. A Memory there came through a Companion Hub, which already
 * lists it, and the Portal refuses these addresses too.
 */
const COMPANION_ZONES = ['ci.computer', 'companionintelligence.com', 'companionintel.com'];

const MAX_ADDRESS_LENGTH = 2048;

function refuse(reason: string): SelfHostedAddressResult {
  return { ok: false, reason };
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).hostname;
  } catch {
    return null;
  }
}

function isThisComputer(host: string): boolean {
  return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost');
}

/** A name with a trailing dot ends in an empty label, so it is not one. */
function isHostName(host: string): boolean {
  return host.length <= 253 && host.split('.').every((label) => LABEL.test(label));
}

function belongsToCompanion(host: string, portalOrigin: string): boolean {
  const portalHost = hostOf(portalOrigin);
  const zones = portalHost ? [...COMPANION_ZONES, portalHost] : COMPANION_ZONES;

  return zones.some((zone) => host === zone || host.endsWith(`.${zone}`));
}

/** Read `value` as an address this Memory can be added by, or say why it cannot. */
export function parseSelfHostedAddress(value: string, portalOrigin: string): SelfHostedAddressResult {
  const input = value.trim();

  if (!input) {
    return refuse('Enter the address this Memory is reached at.');
  }

  if (input.length > MAX_ADDRESS_LENGTH) {
    return refuse('That address is too long.');
  }

  let url: URL;

  try {
    url = new URL(input);
  } catch {
    return refuse('That is not a web address. Enter it like https://memory.example.com.');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return refuse('The address must start with https://, or http:// for this computer.');
  }

  if (url.username || url.password) {
    return refuse('The address cannot contain a user name or password.');
  }

  // The raw text as well: `URL` reads an empty `?` or `#` as no query and no fragment.
  if (url.pathname !== '/' || input.includes('?') || input.includes('#')) {
    return refuse('Enter only the address, with nothing after it (for example https://memory.example.com).');
  }

  const host = url.hostname;

  if (LOOPBACK_HOSTS.has(host)) {
    return { ok: true, address: { origin: url.origin, scope: 'this-computer' } };
  }

  if (url.protocol === 'http:') {
    return refuse(
      'Use https://. Plain http:// works only for this computer (localhost, 127.0.0.1 or [::1]).',
    );
  }

  if (host.startsWith('[') || isIP(host) !== 0) {
    return refuse('Use a host name instead of an IP address.');
  }

  if (!isHostName(host)) {
    return refuse('That is not a valid host name.');
  }

  if (isThisComputer(host)) {
    return { ok: true, address: { origin: url.origin, scope: 'this-computer' } };
  }

  if (belongsToCompanion(host, portalOrigin)) {
    return refuse(
      'That address belongs to Companion. A Memory installed through a Companion Hub is already listed.',
    );
  }

  return { ok: true, address: { origin: url.origin, scope: 'network' } };
}

/** The scope of an origin {@link parseSelfHostedAddress} accepted. */
export function scopeOfOrigin(origin: string): SelfHostedScope {
  return isThisComputer(hostOf(origin) ?? '') ? 'this-computer' : 'network';
}

/** The name the Portal's confirm page starts with when the person gave none. */
export function defaultMemoryName(address: SelfHostedAddress): string {
  return address.scope === 'this-computer'
    ? 'Memory on this computer'
    : new URL(address.origin).hostname.slice(0, 80);
}
