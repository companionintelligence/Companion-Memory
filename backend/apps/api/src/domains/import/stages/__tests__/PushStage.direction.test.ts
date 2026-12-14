import type { CanonicalRecord } from '../../push/canonical';
import { directionAfterSender } from '../PushStage';

/**
 * A mail with no delivery headers is read as the owner's sent copy by the
 * parser (email_direction.ts). Once the push knows the sender, a header-less
 * mail from somebody else is inbound when it was sent to the owner or when it
 * came in from another mail system. Nothing else moves.
 */
const SELF = 'self-person';
const STRANGER = 'stranger-person';
const FRIEND = 'friend-person';
/** The owner has an address Memory knows, so a sender can map to them. */
const KNOWN = true;

function mail(
  basis: string | undefined,
  from = '"He Tester" <stranger@example.net>',
  relayed = false,
): CanonicalRecord {
  return {
    metadata: {
      From: from,
      ...(basis ? { DirectionBasis: basis } : {}),
      ...(relayed ? { Relayed: true } : {}),
    },
  } as unknown as CanonicalRecord;
}

/** The same mail, come in from another mail system (email_direction.ts#wasRelayed). */
function relayedMail(basis: string | undefined, from?: string): CanonicalRecord {
  return mail(basis, from, true);
}

const toOwner = new Map([
  ['from', [STRANGER]],
  ['to', [SELF]],
]);

describe('directionAfterSender', () => {
  it('turns a header-less mail from somebody else to the owner inbound', () => {
    expect(directionAfterSender('outbound', mail('no_delivery_trace'), toOwner, STRANGER, SELF, KNOWN)).toBe(
      'inbound',
    );
  });

  it('counts the owner on Cc as a recipient too', () => {
    const cc = new Map([
      ['from', [STRANGER]],
      ['to', [FRIEND]],
      ['cc', [SELF]],
    ]);

    expect(directionAfterSender('outbound', mail('no_delivery_trace'), cc, STRANGER, SELF, KNOWN)).toBe(
      'inbound',
    );
  });

  it('leaves the Gmail Sent label, and any other basis, as the parser read it', () => {
    expect(directionAfterSender('outbound', mail('sent_label'), toOwner, STRANGER, SELF, KNOWN)).toBe(
      'outbound',
    );
    expect(directionAfterSender('outbound', mail(undefined), toOwner, STRANGER, SELF, KNOWN)).toBe(
      'outbound',
    );
  });

  it('leaves mail the owner sent as outbound', () => {
    const own = new Map([
      ['from', [SELF]],
      ['to', [FRIEND]],
    ]);

    expect(
      directionAfterSender(
        'outbound',
        mail('no_delivery_trace', 'Me <me@example.com>'),
        own,
        SELF,
        SELF,
        KNOWN,
      ),
    ).toBe('outbound');
  });

  it('leaves mail from an address Memory does not know to a third party as outbound', () => {
    // The owner's client filing a copy sent from an alias that is not on their
    // person: the sender resolves to a stranger, the owner is no recipient and
    // it never went from one mail system into another.
    const alias = new Map([
      ['from', [STRANGER]],
      ['to', [FRIEND]],
    ]);

    expect(directionAfterSender('outbound', mail('no_delivery_trace'), alias, STRANGER, SELF, KNOWN)).toBe(
      'outbound',
    );
  });

  it('needs an address in From, and a known owner', () => {
    expect(
      directionAfterSender(
        'outbound',
        mail('no_delivery_trace', 'He Tester'),
        toOwner,
        STRANGER,
        SELF,
        KNOWN,
      ),
    ).toBe('outbound');
    expect(directionAfterSender('outbound', mail('no_delivery_trace'), toOwner, STRANGER, null, KNOWN)).toBe(
      'outbound',
    );
    expect(directionAfterSender('outbound', mail('no_delivery_trace'), toOwner, undefined, SELF, KNOWN)).toBe(
      'outbound',
    );
  });

  it('turns relayed mail between two other people inbound', () => {
    // Quinn to Jordan, on a list or as a Bcc: it came in from another mail
    // system, so it is no copy the sender's client or provider filed. The owner
    // did not write it either.
    const between = new Map([
      ['from', [STRANGER]],
      ['to', [FRIEND]],
    ]);

    expect(
      directionAfterSender('outbound', relayedMail('no_delivery_trace'), between, STRANGER, SELF, KNOWN),
    ).toBe('inbound');
    // Nobody on To or Cc resolved at all: a list address with no Person.
    expect(
      directionAfterSender(
        'outbound',
        relayedMail('no_delivery_trace'),
        new Map([['from', [STRANGER]]]),
        STRANGER,
        SELF,
        KNOWN,
      ),
    ).toBe('inbound');
  });

  it('keeps relayed mail whose sender resolved to the owner outbound', () => {
    // A copy the owner's provider filed with its submission server's Received
    // line. The rule only sees the resolved sender, not the address: that the
    // owner's second address maps to the self Person like the account address
    // does is pinned end to end in mboxDirection.integration.spec.ts.
    const own = new Map([
      ['from', [SELF]],
      ['to', [FRIEND]],
    ]);

    expect(
      directionAfterSender(
        'outbound',
        relayedMail('no_delivery_trace', 'Me <me@example.com>'),
        own,
        SELF,
        SELF,
        KNOWN,
      ),
    ).toBe('outbound');
  });

  it('still needs a sender with an address and a known owner for relayed mail', () => {
    const between = new Map([
      ['from', [STRANGER]],
      ['to', [FRIEND]],
    ]);
    const noSender = new Map([['to', [FRIEND]]]);

    expect(
      directionAfterSender(
        'outbound',
        relayedMail('no_delivery_trace', ''),
        noSender,
        undefined,
        SELF,
        KNOWN,
      ),
    ).toBe('outbound');
    expect(
      directionAfterSender(
        'outbound',
        relayedMail('no_delivery_trace', 'He Tester'),
        between,
        STRANGER,
        SELF,
        KNOWN,
      ),
    ).toBe('outbound');
    expect(
      directionAfterSender('outbound', relayedMail('no_delivery_trace'), between, STRANGER, null, KNOWN),
    ).toBe('outbound');
  });

  it('leaves a relayed mail Gmail filed as Sent outbound', () => {
    const between = new Map([
      ['from', [STRANGER]],
      ['to', [FRIEND]],
    ]);

    expect(directionAfterSender('outbound', relayedMail('sent_label'), between, STRANGER, SELF, KNOWN)).toBe(
      'outbound',
    );
  });

  it('leaves relayed mail outbound while the owner has no address Memory knows', () => {
    // No sender maps to the owner then, so the owner's own mail resolves to a
    // Person of its own and would read as somebody else's.
    const between = new Map([
      ['from', [STRANGER]],
      ['to', [FRIEND]],
    ]);

    expect(
      directionAfterSender('outbound', relayedMail('no_delivery_trace'), between, STRANGER, SELF, false),
    ).toBe('outbound');
  });

  it('never turns an inbound mail around', () => {
    expect(directionAfterSender('inbound', mail('no_delivery_trace'), toOwner, STRANGER, SELF, KNOWN)).toBe(
      'inbound',
    );
  });
});
