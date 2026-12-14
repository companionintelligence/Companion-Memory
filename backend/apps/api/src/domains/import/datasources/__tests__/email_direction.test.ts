import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EmailFileImporter } from '../email';
import {
  emailDirection,
  emailDirectionBasis,
  hasSentLabel,
  isDraft,
  keepTrustedGmailLabels,
  trustedGmailLabels,
  wasRelayed,
} from '../email_direction';
import { GmailFileImporter } from '../gmail';
import type { DirEntry } from '../registry';
import type { Graph, ImportParams } from '../timeline';

import type { EmittedGraph, TestPipeline } from './support/emitted';

describe('email_direction helpers', () => {
  it('outbound when the Gmail Sent label is present', () => {
    expect(emailDirection({ 'X-Gmail-Labels': 'Category Personal,Sent' })).toBe('outbound');
  });

  it('inbound when any receiving-MTA delivery-trace header is present', () => {
    for (const h of [
      'Return-Path',
      'Delivered-To',
      'Authentication-Results',
      'Received-SPF',
      'X-Apparently-To',
    ]) {
      expect(emailDirection({ [h]: 'x', From: 'them@x.io' })).toBe('inbound');
    }

    // Header casing varies across providers; the lookup must be case-insensitive.
    expect(emailDirection({ 'RETURN-PATH': '<them@x.io>' })).toBe('inbound');
  });

  it('outbound when no delivery-trace headers exist (sent copies never pass final delivery)', () => {
    expect(emailDirection({ From: 'Me <me@x.io>', To: 'them@x.io', Subject: 'hi' })).toBe('outbound');
    // DKIM alone is NOT inbound evidence — providers sign outbound mail at submission.
    expect(emailDirection({ From: 'me@x.io', 'DKIM-Signature': 'v=1; d=x.io' })).toBe('outbound');
  });

  it('names what the direction was read from, so the push can tell a Sent label from missing headers', () => {
    expect(emailDirectionBasis({ 'X-Gmail-Labels': 'Sent', 'Return-Path': '<me@example.com>' })).toBe(
      'sent_label',
    );
    expect(emailDirectionBasis({ 'Return-Path': '<alice@example.com>' })).toBe('delivery_trace');
    expect(emailDirectionBasis({ From: 'Alice <alice@example.com>' })).toBe('no_delivery_trace');
  });

  describe('wasRelayed', () => {
    const DATE = 'Mon, 30 Nov 2026 09:00:01 +0000';
    const block = (...lines: string[]) =>
      [...lines, 'From: Quinn <quinn@example.org>', 'Subject: x'].join('\n');
    // The hand-in at the sender's provider: a client logging in.
    const SUBMISSION = `Received: from [192.168.1.20] (cpe-198-51-100-7.isp.example [198.51.100.7]) by smtp.example.org with ESMTPSA id 77B1; ${DATE}`;
    const GOOGLE_STAMP = `X-Received: by 2002:a05:6512:1234:b0:52c with SMTP id x12-20020a05; ${DATE}`;

    it('reads a server of one mail system taking the message from another', () => {
      expect(wasRelayed(block(`Received: from mx.example.org by mail.example.net with SMTP; ${DATE}`))).toBe(
        true,
      );
      // Quinn's provider hands it to Jordan's: the hop above the hand-in counts.
      expect(
        wasRelayed(
          block(
            `Received: from mail.example.org (mail.example.org [203.0.113.10]) by mx.example.net (Postfix) with ESMTPS id 4F2A1 for <jordan@example.net>; ${DATE}`,
            SUBMISSION,
          ),
        ),
      ).toBe(true);
      // Gmail delivering out of Google, under its own stamps.
      expect(
        wasRelayed(
          block(
            `Received: from mail-sor-f41.google.com (mail-sor-f41.google.com. [209.85.220.41]) by mx.example.net with SMTPS id a1; ${DATE}`,
            GOOGLE_STAMP,
          ),
        ),
      ).toBe(true);
      // Exim's lower case, with an envelope-from comment after `by`.
      expect(
        wasRelayed(
          block(
            `Received: from mail.example.org ([203.0.113.10]) by mx.example.net with esmtps (TLS1.3) tls TLS_AES_256_GCM_SHA384 (Exim 4.97) (envelope-from <quinn@example.org>) id 1sX; ${DATE}`,
          ),
        ),
      ).toBe(true);
      // qmail, with the name the other side gave in a comment.
      expect(
        wasRelayed(
          block(
            `RECEIVED: from unknown (HELO mail.example.org) (203.0.113.10) by mx.example.net with SMTP; ${DATE}`,
          ),
        ),
      ).toBe(true);
    });

    it('does not count a sent copy the sender’s provider filed when it was handed in', () => {
      // Sent from a mail client through the provider's submission server.
      expect(wasRelayed(block(SUBMISSION, GOOGLE_STAMP))).toBe(false);
      // Sent from Gmail on the web.
      expect(
        wasRelayed(block(`Received: by 2002:a05:7300:5d0c:b0:1a2 with HTTP; ${DATE}`, GOOGLE_STAMP)),
      ).toBe(false);
      // Sent from Yahoo on the web.
      expect(
        wasRelayed(block(`Received: from 198.51.100.7 by web123.mail.example.net via HTTP; ${DATE}`)),
      ).toBe(false);
      // Exchange, between its own servers and from Outlook.
      expect(
        wasRelayed(
          block(
            `Received: from DM6PR11MB1234.namprd11.prod.outlook.com (2603:10b6:5:1c0::12) by DM6PR11MB5678.namprd11.prod.outlook.com (2603:10b6:5:1c0::34) with Microsoft SMTP Server (version=TLS1_2, cipher=TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384) id 15.20.7000.1; ${DATE}`,
            `Received: from DM6PR11MB1234.namprd11.prod.outlook.com ([fe80::1]) by DM6PR11MB1234.namprd11.prod.outlook.com ([fe80::1%5]) with mapi id 15.20.7000.1; ${DATE}`,
          ),
        ),
      ).toBe(false);
      // sendmail says the client logged in, though the kind is plain ESMTP.
      expect(
        wasRelayed(
          block(
            `Received: from laptop.example.org (cpe-198-51-100-7.isp.example [198.51.100.7]) (authenticated bits=0) by mail.example.org (8.17.1/8.17.1) with ESMTP id 4AB; ${DATE}`,
          ),
        ),
      ).toBe(false);
    });

    it('does not count a hop inside one network or one mail system', () => {
      // A content filter on the same server.
      expect(
        wasRelayed(
          block(
            `Received: from localhost (localhost [127.0.0.1]) by mail.example.org (Postfix) with ESMTP id 1A; ${DATE}`,
            SUBMISSION,
          ),
        ),
      ).toBe(false);
      // A provider's internal network.
      expect(
        wasRelayed(
          block(
            `Received: from compute3.internal (compute3.nyi.internal [10.202.2.43]) by mailout.nyi.internal (Postfix) with ESMTP id 5C; ${DATE}`,
            SUBMISSION,
          ),
        ),
      ).toBe(false);
      // A provider passing it between its own public servers.
      expect(
        wasRelayed(
          block(
            `Received: from smtp-out.example.org (smtp-out.example.org [203.0.113.20]) by relay.example.org with ESMTPS id 9D; ${DATE}`,
            SUBMISSION,
          ),
        ),
      ).toBe(false);
      // Postfix picking up mail written on the same machine.
      expect(
        wasRelayed(block(`Received: by mail.example.org (Postfix, from userid 1000) id 3F; ${DATE}`)),
      ).toBe(false);
      // A taking server named with nothing to compare.
      expect(wasRelayed(block(`Received: from mail.example.org by mx with SMTP; ${DATE}`))).toBe(false);
    });

    it('reads nothing a client or a sender writes', () => {
      // A copy the owner's client filed in Sent: no server ever handled it.
      expect(wasRelayed('From: Me <me@x.io>\nTo: them@x.io\nX-Mailer: Thunderbird')).toBe(false);
      expect(wasRelayed('From: me@x.io\nDKIM-Signature: v=1; d=x.io')).toBe(false);
    });
  });

  it('hasSentLabel matches the Sent label among comma-separated labels', () => {
    expect(hasSentLabel('Inbox, Sent, Important')).toBe(true);
    expect(hasSentLabel('Inbox, Important')).toBe(false);
    expect(hasSentLabel(undefined)).toBe(false);
  });

  it('isDraft detects Thunderbird and Gmail draft markers', () => {
    expect(isDraft({ 'X-Mozilla-Draft-Info': 'internal/draft; vcard=0' })).toBe(true);
    expect(isDraft({ 'X-Gmail-Labels': 'Draft' })).toBe(true);
    expect(isDraft({ 'X-Gmail-Labels': 'Drafts, Important' })).toBe(true);
    expect(isDraft({ 'X-Gmail-Labels': 'Category Personal', 'Return-Path': '<a@x.io>' })).toBe(false);
    expect(isDraft({ Subject: 'hi' })).toBe(false);
  });
});

function tmp(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-direction-'));
  const f = path.join(dir, name);
  fs.writeFileSync(f, content, 'utf8');

  return f;
}

describe('email datasource surfaces Direction + From/To in metadata', () => {
  it('email.ts marks a delivered message inbound and records From/To', async () => {
    const eml = tmp(
      'in.eml',
      'Return-Path: <alice@example.com>\nAuthentication-Results: mx.example.com; spf=pass\nSubject: Hi\nDate: Fri, 02 Jan 2025 10:00:00 -0000\nFrom: Alice <alice@example.com>\nTo: Bob <bob@example.com>\n\nbody',
    );
    const fi = new EmailFileImporter();
    const pipeline: EmittedGraph[] = [];
    await fi.fileImport({}, { filename: path.basename(eml), fullPath: eml }, {
      pipeline,
      timeframe: {},
      log: () => {},
    } as unknown as ImportParams);
    const item = pipeline.find((p) => p.item)!.item;
    expect(item.metadata.Direction).toBe('inbound');
    expect(item.metadata.DirectionBasis).toBe('delivery_trace');
    expect(item.metadata.From).toContain('alice@example.com');
    expect(item.metadata.To).toContain('bob@example.com');
  });

  it('email.ts marks a submission-filed copy (no delivery-trace headers) outbound', async () => {
    const eml = tmp(
      'out.eml',
      'Subject: Hi\nDate: Fri, 02 Jan 2025 10:00:00 -0000\nFrom: Me <me@example.com>\nTo: Bob <bob@example.com>\nX-Mailer: Thunderbird\n\nbody',
    );
    const fi = new EmailFileImporter();
    const pipeline: EmittedGraph[] = [];
    await fi.fileImport({}, { filename: path.basename(eml), fullPath: eml }, {
      pipeline,
      timeframe: {},
      log: () => {},
    } as unknown as ImportParams);
    const item = pipeline.find((p) => p.item)!.item;
    expect(item.metadata.Direction).toBe('outbound');
    expect(item.metadata.DirectionBasis).toBe('no_delivery_trace');
  });

  it('email.ts marks a relayed mail with no delivery stamp and leaves its direction to the push', async () => {
    // Quinn to Jordan, handed from one mail system to another, with no
    // Return-Path: the parser does not know the owner, so it stays outbound
    // here and carries the hand-over as Relayed. The third message is a copy a
    // provider filed when its client sent it: only the hand-in, not Relayed.
    const mbox = tmp(
      'between.mbox',
      'From quinn@example.org Mon Nov 30 09:00:00 2026\n' +
        'Received: from mx.example.org by mail.example.net with SMTP; Mon, 30 Nov 2026 09:00:01 +0000\n' +
        'From: Quinn <quinn@example.org>\nTo: Jordan <jordan@example.org>\nSubject: Garden plans\n' +
        'Date: Mon, 30 Nov 2026 09:00:00 +0000\nMessage-ID: <between-1@example.org>\n\nbody\n\n' +
        'From quinn@example.org Mon Nov 30 10:00:00 2026\n' +
        'From: Quinn <quinn@example.org>\nTo: Jordan <jordan@example.org>\nSubject: Seed order\n' +
        'Date: Mon, 30 Nov 2026 10:00:00 +0000\nMessage-ID: <between-2@example.org>\n\nbody\n\n' +
        'From quinn@example.org Mon Nov 30 11:00:00 2026\n' +
        'Received: from [192.168.1.20] (cpe-198-51-100-7.isp.example [198.51.100.7]) by smtp.example.org with ESMTPSA id 77B1; Mon, 30 Nov 2026 11:00:01 +0000\n' +
        'X-Received: by 2002:a05:6512:1234:b0:52c with SMTP id x12-20020a05; Mon, 30 Nov 2026 11:00:01 +0000\n' +
        'From: Quinn <quinn@example.org>\nTo: Jordan <jordan@example.org>\nSubject: Fence paint\n' +
        'Date: Mon, 30 Nov 2026 11:00:00 +0000\nMessage-ID: <between-3@example.org>\n\nbody\n',
    );
    const pipeline: EmittedGraph[] = [];
    await new EmailFileImporter().fileImport({}, { filename: path.basename(mbox), fullPath: mbox }, {
      pipeline,
      timeframe: {},
      log: () => {},
    } as unknown as ImportParams);
    const metas = pipeline.filter((p) => p.item).map((p) => p.item.metadata);

    expect(metas).toHaveLength(3);
    expect(metas[0]).toMatchObject({
      Direction: 'outbound',
      DirectionBasis: 'no_delivery_trace',
      Relayed: true,
    });
    // No Received line, then only the hand-in: neither went between systems.
    for (const meta of metas.slice(1)) {
      expect(meta).toMatchObject({ Direction: 'outbound', DirectionBasis: 'no_delivery_trace' });
      expect(meta.Relayed).toBeUndefined();
    }
  });

  it('email.ts skips Thunderbird drafts entirely', async () => {
    const eml = tmp(
      'draft.eml',
      'X-Mozilla-Draft-Info: internal/draft; vcard=0\nSubject: Unsent thoughts\nDate: Fri, 02 Jan 2025 10:00:00 -0000\nFrom: Me <me@example.com>\nTo: Bob <bob@example.com>\n\nbody',
    );
    const fi = new EmailFileImporter();
    const pipeline: EmittedGraph[] = [];
    const drops: string[] = [];
    (pipeline as TestPipeline).drop = (r: string) => drops.push(r);
    await fi.fileImport({}, { filename: path.basename(eml), fullPath: eml }, {
      pipeline,
      timeframe: {},
      log: () => {},
    } as unknown as ImportParams);
    expect(pipeline.filter((p) => p.item).length).toBe(0);
    expect(drops).toContain('draft');
  });

  it('gmail.ts derives outbound from the X-Gmail-Labels Sent label', async () => {
    const mbox = tmp(
      'sent.mbox',
      'From me@example.com Sat Jan 01 00:00:00 2024\nDate: Sat, 01 Jan 2024 00:00:00 +0000\nFrom: Me <me@example.com>\nTo: Friend <friend@example.com>\nX-Gmail-Labels: Sent\nMessage-ID: <s1@mx.example.com>\nSubject: Outgoing\n\nhello\n',
    );
    const imp = new GmailFileImporter();
    const collected: EmittedGraph[] = [];
    await imp.fileImport(
      undefined,
      { fullPath: mbox } as DirEntry,
      {
        timeframe: undefined,
        pipeline: { push: (g: Graph) => collected.push(g as EmittedGraph) },
      } as unknown as ImportParams,
    );
    const item = collected.find((c) => c.item)!.item;
    expect(item.metadata.Direction).toBe('outbound');
    expect(item.metadata.To).toContain('friend@example.com');
  });

  it('gmail.ts derives inbound for delivered mail (Category Personal + delivery trace)', async () => {
    const mbox = tmp(
      'recv.mbox',
      'From friend@example.com Sat Jan 01 00:00:00 2024\nReturn-Path: <friend@example.com>\nDelivered-To: me@example.com\nDate: Sat, 01 Jan 2024 00:00:00 +0000\nFrom: Friend <friend@example.com>\nTo: Me <me@example.com>\nX-Gmail-Labels: Category Personal\nMessage-ID: <r1@mx.example.com>\nSubject: Incoming\n\nhello\n',
    );
    const imp = new GmailFileImporter();
    const collected: EmittedGraph[] = [];
    await imp.fileImport(
      undefined,
      { fullPath: mbox } as DirEntry,
      {
        timeframe: undefined,
        pipeline: { push: (g: Graph) => collected.push(g as EmittedGraph) },
      } as unknown as ImportParams,
    );
    const item = collected.find((c) => c.item)!.item;
    expect(item.metadata.Direction).toBe('inbound');
  });

  it('gmail.ts marks a relayed mail with no delivery stamp the same way', async () => {
    const mbox = tmp(
      'relayed.mbox',
      'From quinn@example.org Sat Jan 01 00:00:00 2024\nReceived: from mx.example.org by mail.example.net with SMTP; Sat, 01 Jan 2024 00:00:01 +0000\nDate: Sat, 01 Jan 2024 00:00:00 +0000\nFrom: Quinn <quinn@example.org>\nTo: Jordan <jordan@example.org>\nMessage-ID: <rl1@mx.example.com>\nSubject: Relayed\n\nhello\n',
    );
    const imp = new GmailFileImporter();
    const collected: EmittedGraph[] = [];
    await imp.fileImport(
      undefined,
      { fullPath: mbox } as DirEntry,
      {
        timeframe: undefined,
        pipeline: { push: (g: Graph) => collected.push(g as EmittedGraph) },
      } as unknown as ImportParams,
    );
    const item = collected.find((c) => c.item)!.item;
    expect(item.metadata).toMatchObject({
      Direction: 'outbound',
      DirectionBasis: 'no_delivery_trace',
      Relayed: true,
    });
  });

  it('gmail.ts skips messages labeled Draft', async () => {
    const mbox = tmp(
      'draft.mbox',
      'From me@example.com Sat Jan 01 00:00:00 2024\nDate: Sat, 01 Jan 2024 00:00:00 +0000\nFrom: Me <me@example.com>\nTo: Friend <friend@example.com>\nX-Gmail-Labels: Draft\nMessage-ID: <d1@mx.example.com>\nSubject: Never sent\n\nhello\n',
    );
    const imp = new GmailFileImporter();
    const collected: EmittedGraph[] = [];
    const drops: string[] = [];
    await imp.fileImport(
      undefined,
      { fullPath: mbox } as DirEntry,
      {
        timeframe: undefined,
        pipeline: {
          push: (g: Graph) => collected.push(g as EmittedGraph),
          drop: (r: string) => drops.push(r),
        },
      } as unknown as ImportParams,
    );
    expect(collected.filter((c) => c.item).length).toBe(0);
    expect(drops).toContain('draft');
  });
});

/**
 * `X-Gmail-Labels` is a header like any other, so a sender can write one. Only
 * the one Takeout prepends is Google's: the first, above every transport
 * header. A forged `Sent` used to file a stranger's mail as the owner's, and
 * the push then took the stranger's address for one of the owner's.
 */
describe('only the X-Gmail-Labels Google wrote is trusted', () => {
  const RECEIVED =
    'Received: from mail.evil.example (mail.evil.example [203.0.113.5]) by mx.google.com with ESMTPS; Tue, 01 Sep 2026 10:00:01 +0000';

  it('trusts the label Takeout prepends above the message, Sent included', () => {
    expect(
      trustedGmailLabels(
        [
          'X-GM-THRID: 1',
          'X-Gmail-Labels: Sent',
          'From: Me <me.alias@example.org>',
          'To: f@example.net',
        ].join('\n'),
      ),
    ).toEqual({ labels: 'Sent', sentLabelRefused: false });
    // Mail the owner sent to themself: Sent and Inbox, then the delivery headers.
    expect(
      trustedGmailLabels(
        ['X-GM-THRID: 2', 'X-Gmail-Labels: Inbox,Sent', 'Delivered-To: me@example.com', RECEIVED].join('\n'),
      ),
    ).toEqual({ labels: 'Inbox,Sent', sentLabelRefused: false });
  });

  it("refuses a Sent label after Google's own header (a Takeout of a forged mail)", () => {
    const raw = [
      'X-GM-THRID: 3',
      'X-Gmail-Labels: Inbox,Unread',
      'Delivered-To: me@example.com',
      RECEIVED,
      'From: "Eve" <eve@evil.example>',
      'X-Gmail-Labels: Sent',
    ].join('\n');

    expect(trustedGmailLabels(raw)).toEqual({ labels: 'Inbox,Unread', sentLabelRefused: true });
  });

  it('refuses a lone Sent label written below a Received header', () => {
    const raw = [RECEIVED, 'From: "Mallory" <mallory@evil.example>', 'X-Gmail-Labels: Sent'].join('\n');

    expect(trustedGmailLabels(raw)).toEqual({ labels: undefined, sentLabelRefused: true });
  });

  it('decodes the value the way the importer parses it', () => {
    expect(
      trustedGmailLabels('X-Gmail-Labels: =?UTF-8?Q?Sent?=', (v) => v.replace('=?UTF-8?Q?Sent?=', 'Sent')),
    ).toEqual({
      labels: 'Sent',
      sentLabelRefused: false,
    });
  });

  it('leaves the parsed map with the trusted value only, whatever casing the duplicates used', () => {
    const map: Record<string, string> = {
      'X-Gmail-Labels': 'Inbox,Unread, Sent',
      'x-gmail-labels': 'Sent',
      From: 'Eve <eve@evil.example>',
    };
    const raw = [
      'X-Gmail-Labels: Inbox,Unread',
      RECEIVED,
      'X-Gmail-Labels: Sent',
      'x-gmail-labels: Sent',
    ].join('\n');

    expect(keepTrustedGmailLabels(map, raw).sentLabelRefused).toBe(true);
    expect(map).toEqual({ 'X-Gmail-Labels': 'Inbox,Unread', From: 'Eve <eve@evil.example>' });
    expect(emailDirectionBasis(map)).toBe('no_delivery_trace');
  });
});

describe('the importers never read a forged Sent label', () => {
  async function gmailItems(mbox: string) {
    const collected: EmittedGraph[] = [];
    await new GmailFileImporter().fileImport(
      undefined,
      { fullPath: tmp('takeout.mbox', mbox) } as DirEntry,
      {
        timeframe: undefined,
        pipeline: { push: (g: Graph) => collected.push(g as EmittedGraph) },
      } as unknown as ImportParams,
    );

    return collected.filter((c) => c.item).map((c) => c.item.metadata);
  }

  const takeoutMail = (n: number, labels: string, from: string, extra = '') =>
    `From 1700000000${n}@xxx Tue Sep 01 10:00:00 +0000 2026\n` +
    `X-GM-THRID: 17000000${n}\n` +
    `X-Gmail-Labels: ${labels}\n` +
    `Delivered-To: me@example.com\n` +
    `Received: by 2002:a05:1234 with SMTP id ${n}; Tue, 01 Sep 2026 10:00:01 +0000\n` +
    `Return-Path: <${from.replace(/.*<|>.*/g, '')}>\n` +
    `Date: Tue, 01 Sep 2026 10:00:00 +0000\n` +
    `From: ${from}\n` +
    `To: Me <me@example.com>\n` +
    `Message-ID: <spoof-${n}@example.test>\n` +
    `Subject: mail ${n}\n` +
    extra +
    `\nbody ${n}\n\n`;

  it("gmail.ts: Google's Inbox label wins over a forged Sent header later in the mail", async () => {
    const [meta] = await gmailItems(
      takeoutMail(1, 'Inbox,Unread', '"Eve" <eve@evil.example>', 'X-Gmail-Labels: Sent\n'),
    );

    expect(meta.DirectionBasis).toBe('delivery_trace');
    expect(meta.Direction).toBe('inbound');
    expect(meta.SentLabelRefused).toBe(true);
  });

  it('gmail.ts: many forged mails in one Takeout are all inbound, none filed as Sent', async () => {
    const mbox = Array.from({ length: 25 }, (_, i) =>
      takeoutMail(
        i + 10,
        'Inbox',
        `"Spoof ${i}" <spoof${i}@evil.example>`,
        'X-Gmail-Labels: Sent,Important\n',
      ),
    ).join('');
    const metas = await gmailItems(mbox);

    expect(metas).toHaveLength(25);
    expect(metas.filter((m) => m.DirectionBasis === 'sent_label')).toHaveLength(0);
    expect(metas.every((m) => m.Direction === 'inbound' && m.SentLabelRefused === true)).toBe(true);
  });

  it("gmail.ts: the owner's own Sent mail from an alias keeps its Sent label", async () => {
    const mbox =
      'From 1@xxx Tue Sep 01 10:00:00 +0000 2026\nX-GM-THRID: 1\nX-Gmail-Labels: Sent\n' +
      'Date: Tue, 01 Sep 2026 10:00:00 +0000\nFrom: "Me" <me.alias@example.org>\nTo: Fran <fran@example.net>\n' +
      'Message-ID: <own-1@example.test>\nSubject: from my alias\n\nhello\n';
    const [meta] = await gmailItems(mbox);

    expect(meta.DirectionBasis).toBe('sent_label');
    expect(meta.Direction).toBe('outbound');
    expect(meta.SentLabelRefused).toBeUndefined();
  });

  it('email.ts: a lone Sent label below the Received headers of a delivered mail is refused', async () => {
    const eml = tmp(
      'forged.eml',
      'Received: from mail.evil.example by mx.example.com with ESMTP; Tue, 01 Sep 2026 10:00:01 +0000\n' +
        'Date: Tue, 01 Sep 2026 10:00:00 +0000\nFrom: "Mallory" <mallory@evil.example>\nTo: Me <me@example.com>\n' +
        'Message-ID: <forged-1@example.test>\nSubject: forged\nX-Gmail-Labels: Sent\n\nbody',
    );
    const pipeline: EmittedGraph[] = [];
    await new EmailFileImporter().fileImport({}, { filename: path.basename(eml), fullPath: eml }, {
      pipeline,
      timeframe: {},
      log: () => {},
    } as unknown as ImportParams);
    const item = pipeline.find((p) => p.item)!.item;

    expect(item.metadata.DirectionBasis).not.toBe('sent_label');
    expect(item.metadata.SentLabelRefused).toBe(true);
  });
});
