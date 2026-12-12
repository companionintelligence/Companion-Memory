/*
 * Shared email direction / draft derivation for the mbox/eml importers
 * (gmail.ts, email.ts). Works from each message's OWN headers — never the
 * containing file's name (a Thunderbird export called "Sent" is just a file
 * name) and never user configuration.
 *
 * An email is INBOUND when it was delivered TO the user's mailbox, and final
 * delivery leaves receiving-MTA evidence in the headers:
 *   - Return-Path             — stamped at final delivery (RFC 5321 §4.4)
 *   - Delivered-To            — Gmail/qmail/postfix final-delivery stamp
 *   - Authentication-Results  — receiver's SPF/DKIM/DMARC verdict (RFC 8601)
 *   - Received-SPF            — older receiving-side SPF verdict
 *   - X-Apparently-To         — Yahoo's delivery stamp
 * A sent copy is filed at submission (by the client or provider) and never
 * passes final delivery to the user's own mailbox, so it carries NONE of
 * these. Measured on a real Yahoo/Thunderbird IMAP export: 0 of 2,293 Sent
 * messages had any of them vs 4,610 of 4,610 messages in delivered folders.
 * DKIM-Signature is deliberately NOT an inbound signal — providers sign
 * outbound mail at submission too.
 *
 * Gmail Takeout additionally tags the user's own sent mail with a `Sent`
 * label in `X-Gmail-Labels`; that self-contained signal is trusted first.
 *
 * Returns 'outbound' | 'inbound'. The canonical mapping
 * (mapping.ts#directionFor) normalises these to CI-Server's inbound/outbound,
 * so emitting them in the item metadata `Direction` field is enough to carry
 * direction through the push.
 */

/** Headers only a receiving MTA writes; any one present ⇒ delivered ⇒ inbound. */
const DELIVERY_TRACE_HEADERS = [
  'return-path',
  'delivered-to',
  'authentication-results',
  'received-spf',
  'x-apparently-to',
];

/** Case-insensitive header lookup (parseHeaders preserves original casing). */
function headerValue(headers: Record<string, string>, name: string): string | undefined {
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === name) {
      return headers[k];
    }
  }

  return undefined;
}

/**
 * The trace line every mail server that handles a message prepends, whether it
 * passes the message on or delivers it (RFC 5321 §4.4). Google writes its own
 * copy of it as `X-Received`. See {@link wasRelayed}.
 */
const RELAY_HEADERS = ['received', 'x-received'];

/**
 * Headers a relaying or receiving MTA prepends on the way to the mailbox. A
 * header written BELOW one of these was already in the message when that hop
 * saw it, so the sender (or an earlier hop) wrote it.
 */
const TRANSPORT_HEADERS = new Set([
  ...RELAY_HEADERS,
  'arc-seal',
  'arc-message-signature',
  'arc-authentication-results',
  ...DELIVERY_TRACE_HEADERS,
]);

/** What {@link trustedGmailLabels} made of a message's `X-Gmail-Labels` headers. */
export interface GmailLabelsVerdict {
  /** The labels Google wrote, or undefined when no header can be Google's. */
  labels: string | undefined;
  /**
   * True when a header the sender could have written claimed the `Sent` label
   * and was ignored: the one header's value, or any header after the first.
   */
  sentLabelRefused: boolean;
}

/**
 * The `X-Gmail-Labels` value Google wrote, read from a message's raw (unfolded)
 * header block.
 *
 * `X-Gmail-Labels` is an ordinary header, so anybody can put one in a mail they
 * send. Takeout prepends its own, with `X-GM-THRID`, above every header the
 * message arrived with, and every MTA on the way prepends its `Received` above
 * whatever the sender wrote. So only the FIRST `X-Gmail-Labels` can be
 * Google's, and only when no transport header comes before it: one written
 * below a `Received` was in the mail before delivery. A Takeout of a mail that
 * carries a forged `X-Gmail-Labels: Sent` has Google's `Inbox` header first and
 * the forgery further down, and a parsed header map that joins duplicates (or
 * keeps the last) hands the forgery to every reader.
 */
export function trustedGmailLabels(
  headersRaw: string,
  decode: (value: string) => string = (value) => value,
): GmailLabelsVerdict {
  let labels: string | undefined;
  let seenLabels = false;
  let seenTransport = false;
  let sentLabelRefused = false;

  for (const line of headersRaw.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) {
      continue;
    }

    const name = line.slice(0, idx).trim().toLowerCase();

    if (name === 'x-gmail-labels') {
      const value = decode(line.slice(idx + 1).trim());
      if (!seenLabels && !seenTransport) {
        labels = value;
      } else if (hasSentLabel(value)) {
        sentLabelRefused = true;
      }

      seenLabels = true;
    } else if (TRANSPORT_HEADERS.has(name)) {
      seenTransport = true;
    }
  }

  return { labels, sentLabelRefused };
}

/**
 * Replace every `X-Gmail-Labels` entry of a parsed header map with the one
 * {@link trustedGmailLabels} reads from the same raw header block, so the
 * direction, draft and bulk readers only ever see Google's labels. Returns the
 * verdict, whose `sentLabelRefused` the importers carry to the push. `decode`
 * is the importer's encoded-word decoder, so the value matches what its own
 * header parser stores.
 */
export function keepTrustedGmailLabels(
  headers: Record<string, string>,
  headersRaw: string,
  decode?: (value: string) => string,
): GmailLabelsVerdict {
  const verdict = trustedGmailLabels(headersRaw, decode);

  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === 'x-gmail-labels') {
      delete headers[k];
    }
  }

  if (verdict.labels !== undefined) {
    headers['X-Gmail-Labels'] = verdict.labels;
  }

  return verdict;
}

/** True when the X-Gmail-Labels header contains the `Sent` label. */
export function hasSentLabel(labelsHeader: string | undefined): boolean {
  if (!labelsHeader) {
    return false;
  }

  return labelsHeader
    .toLowerCase()
    .split(',')
    .map((l) => l.trim())
    .includes('sent');
}

/**
 * True for saved drafts — messages that were never sent, which the importers
 * skip entirely (an unsent message is not correspondence worth tracking).
 * Thunderbird stamps drafts with `X-Mozilla-Draft-Info`; Gmail Takeout labels
 * them `Draft` in `X-Gmail-Labels`.
 */
export function isDraft(headers: Record<string, string>): boolean {
  if (headerValue(headers, 'x-mozilla-draft-info') !== undefined) {
    return true;
  }

  const labels = headerValue(headers, 'x-gmail-labels');
  if (!labels) {
    return false;
  }

  return labels
    .toLowerCase()
    .split(',')
    .some((l) => l.trim() === 'draft' || l.trim() === 'drafts');
}

/**
 * What a message's direction was read from, carried to the push as item
 * metadata `DirectionBasis`:
 *  - `sent_label` — Gmail filed it as Sent: the owner's own mail, final;
 *  - `delivery_trace` — a receiving MTA stamped it: delivered, so inbound;
 *  - `no_delivery_trace` — neither. Read as outbound (a sent copy), but it is
 *    only an absence, and the push may overrule it once it knows the sender
 *    is somebody else writing to the owner, or somebody else's mail that came
 *    in from another mail system ({@link wasRelayed}; PushStage,
 *    `directionAfterSender`).
 */
export type EmailDirectionBasis = 'sent_label' | 'delivery_trace' | 'no_delivery_trace';

/** Which of the {@link EmailDirectionBasis} signals a message's parsed headers carry. */
export function emailDirectionBasis(headers: Record<string, string>): EmailDirectionBasis {
  if (hasSentLabel(headerValue(headers, 'x-gmail-labels'))) {
    return 'sent_label';
  }

  const keys = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
  if (DELIVERY_TRACE_HEADERS.some((h) => keys.has(h))) {
    return 'delivery_trace';
  }

  return 'no_delivery_trace';
}

/**
 * The `with` kinds a server writes when it took the message from another server
 * over SMTP (RFC 5321 §4.4, RFC 3848). Google writes `SMTPS` for the same. Left
 * out on purpose, so never evidence of a relay:
 *  - every authenticated kind (`ESMTPA`, `ESMTPSA`, `UTF8SMTPA`, ...): a mail
 *    client logging in to hand over mail it sends;
 *  - webmail (`HTTP`, `HTTPS`, and Yahoo's `via HTTP` with no `with` at all);
 *  - Exchange (`mapi`, `Microsoft SMTP Server`), which writes the same line for
 *    a client handing a message in as for another server passing it on;
 *  - `LMTP` and `local`: a server putting a message in its own mailbox store.
 */
const SERVER_TO_SERVER_PROTOCOLS = new Set(['smtp', 'smtps', 'esmtp', 'esmtps', 'utf8smtp', 'utf8smtps']);

/** Names that only mean something inside one network (RFC 6761, RFC 6762, RFC 8375). */
const PRIVATE_HOST = /(^|\.)(localhost|local|localdomain|internal|lan|home\.arpa)$/i;

const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
const IPV6 = /[[(](?:ipv6:)?([0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7})[\])]/gi;
/** A dotted host name whose last label starts with a letter, so never an IPv4 address. */
const HOST_NAME = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*\b/gi;

/** Loopback, RFC 1918, IPv6 loopback, unique-local or link-local. */
function isPrivateAddress(address: string): boolean {
  if (address.includes(':')) {
    const v = address.toLowerCase();

    return v === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(v) || v.startsWith('fe80:');
  }

  const [a, b] = address.split('.').map(Number);

  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * The last two labels of a host name, which two hosts of one mail system share.
 * Two systems under one public suffix (`a.co.uk`, `b.co.uk`) share them too and
 * read as one, which only keeps a message's outbound reading.
 */
function mailSystem(host: string): string | null {
  const labels = host
    .toLowerCase()
    .replace(/[.;,]+$/, '')
    .split('.');

  return labels.length >= 2 && /[a-z]/.test(labels[labels.length - 1]) ? labels.slice(-2).join('.') : null;
}

/**
 * Whether one `Received` (or `X-Received`) value records a server taking the
 * message from a server of ANOTHER mail system over plain SMTP: the message
 * travelled between two systems, so it is no copy a sender's own provider filed
 * when it was handed in. Not when:
 *  - there is no `from` clause: Google's own `by 2002:... with SMTP id` stamps,
 *    Postfix's pickup of local mail;
 *  - the kind is not in {@link SERVER_TO_SERVER_PROTOCOLS}, or the line says a
 *    client logged in (`(authenticated bits=0)`, `(Authenticated sender: ...)`);
 *  - the server it came from is on the same network (a loopback or private
 *    address, or with no address a `localhost` or `.internal` name): a content
 *    filter or an internal hop;
 *  - the server it came from is in the same mail system as the one that took
 *    it, or the taking server's name gives no system to compare (`by mx`).
 */
function crossesMailSystems(value: string): boolean {
  // The date follows the last ';'.
  const semi = value.lastIndexOf(';');
  const clauses = (semi === -1 ? value : value.slice(0, semi)).trim();

  if (/\bauthenticated\b/i.test(clauses)) {
    return false;
  }

  // Comments blanked out at the same length, so a `with` or `by` inside one is
  // not read as a clause and positions still line up with `clauses`.
  let bare = clauses;
  for (let previous = ''; previous !== bare;) {
    previous = bare;
    bare = bare.replace(/\([^()]*\)/g, (comment) => ' '.repeat(comment.length));
  }

  const by = /\sby\s+(\S+)/i.exec(bare);
  const protocol = /\swith\s+([a-z0-9]+)/i.exec(bare)?.[1]?.toLowerCase();

  if (!/^from\s/i.test(bare) || !by || !protocol || !SERVER_TO_SERVER_PROTOCOLS.has(protocol)) {
    return false;
  }

  // What the taking server wrote about where the message came from: the name
  // the other side gave, then (in the comment after it) the name and address of
  // the connection it saw.
  const fromSide = clauses.slice(0, by.index);
  const given = /^from\s+\[?(?:ipv6:)?([^\s\]()]+)/i.exec(fromSide)?.[1] ?? '';
  const addresses = [
    ...[...fromSide.matchAll(IPV4)].map((m) => m[0]),
    ...[...fromSide.matchAll(IPV6)].map((m) => m[1]),
  ];
  const names = [...fromSide.matchAll(HOST_NAME)].map((m) => m[0]);

  // The connection's address is the server's own reading, so it decides when
  // there is one. Without one, only a name that cannot be on the Internet does.
  const sameNetwork = addresses.length > 0 ? addresses.every(isPrivateAddress) : PRIVATE_HOST.test(given);
  const taker = mailSystem(by[1]);

  if (sameNetwork || taker == null) {
    return false;
  }

  return !names.some((name) => mailSystem(name) === taker);
}

/**
 * True when the message travelled from one mail system into another on its way
 * to the mailbox it was exported from: one of its `Received` (or `X-Received`)
 * lines records a server taking it from a server of another system over plain
 * SMTP ({@link crossesMailSystems}). Carried to the push as item metadata
 * `Relayed`.
 *
 * A copy the sender's client filed in Sent has no `Received` line. A copy the
 * sender's provider filed when it was handed in has only the lines of that
 * hand-in: the client logging in (`ESMTPSA`, webmail over `HTTP`) and the
 * provider's own stamps. Neither counts, so mail the owner sent from an address
 * Memory does not know is never `Relayed`, nor is a delegate's copy of mail
 * sent in somebody else's name.
 *
 * Not a direction on its own: the push reads it once it knows the sender is
 * somebody other than the owner (PushStage, `directionAfterSender`). Takes the
 * raw header block, unfolded, so every trace line is read.
 */
export function wasRelayed(headersRaw: string): boolean {
  for (const line of headersRaw.split(/\r?\n/)) {
    const idx = line.indexOf(':');

    if (idx > 0 && RELAY_HEADERS.includes(line.slice(0, idx).trim().toLowerCase())) {
      if (crossesMailSystems(line.slice(idx + 1))) {
        return true;
      }
    }
  }

  return false;
}

/** Derive 'outbound' | 'inbound' from a message's parsed headers. */
export function emailDirection(headers: Record<string, string>): 'outbound' | 'inbound' {
  return emailDirectionBasis(headers) === 'delivery_trace' ? 'inbound' : 'outbound';
}
