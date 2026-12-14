import { DataSource, type FindOptionsWhere } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { LoggerService } from '@ci/common/logging';
import {
  AskAnswerEntity,
  AskAnswerService,
  AskAuditEntity,
  AskAuditService,
  AskEntity,
  AskExpiryService,
  AskGrantEntity,
  AskService,
  DEFAULT_ASK_TTL_HOURS,
  GrantService,
} from '@ci/domains/asks';
import { EventEntity } from '@ci/domains/memory';
import { PeerAskCorrelationEntity, PeerAskService, PeerLinkEntity } from '@ci/domains/peers';
import { UserEntity } from '@ci/domains/user';

import { databaseAvailability, resolveConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { GlobalUID } from '../../types/GlobalUID';
import { AskResolver } from '../AskResolver';

/**
 * What the owner's disclosure history and relationship card count, against
 * real Postgres, for every way an ask ends.
 *
 * The card reads "N answers · M items shared": answers are `autoAnswered +
 * reviewed` from `askDisclosureSummary`, items are `itemsDisclosed`. Each history
 * row carries `itemsShared` and `answerForm`, the second read from the ask's
 * answer row by `AskAnswerService.formsByAskIds`. That read does not scope by
 * user itself; it trusts the ask ids of rows `listForResponder` already scoped.
 * So this runs the whole path through the resolver, with a second responder on
 * the same box and the asker looking too. It checks nobody sees anybody else's
 * rows, counts or forms.
 *
 * Opt-in: set `ASKS_TEST_DATABASE_URL` (or `DATABASE_URL` / `DATABASE_PASSWORD`,
 * as `yarn test` already does from the repo-root `.env`) to a database with
 * migrations applied.
 */
const availability = databaseAvailability({ urlEnvVar: 'ASKS_TEST_DATABASE_URL' });
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[asks/AskDisclosureCounts.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

describeWithDatabase(
  `disclosure counts per ask outcome — against real Postgres (${availability.target})`,
  () => {
    const owner = uuidv7();
    const asker = uuidv7();
    const otherResponder = uuidv7();
    const linkId = uuidv7();
    const peerSubject = `sub-${linkId}`;

    const noopLogger = {
      setContext: () => undefined,
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined,
    } as unknown as LoggerService;

    let dataSource: DataSource;
    let schemaLock: SchemaLock | null = null;
    let grantService: GrantService;
    let askService: AskService;
    let answerService: AskAnswerService;
    let auditService: AskAuditService;
    let peerAsk: PeerAskService;
    let resolver: AskResolver;
    const executor = { execute: jest.fn() };

    /** Matches the executor hands back for the next run, as `{ id, type }` references. */
    function nextMatches(n: number): void {
      executor.execute.mockResolvedValueOnce(
        Array.from({ length: n }, () => ({ id: uuidv7(), type: 'file' })),
      );
    }

    const as = (userId: string) => ({ userId }) as never;

    /** A local ask through `createAsk`, as the web app sends it. Returns the raw ask id. */
    async function localAsk(
      from: string,
      to: string,
      query: { queryType: string; prompt: string; dataClass?: string },
    ) {
      const payload = await resolver.createAsk(as(from), {
        responderId: GlobalUID.encode('user', to),
        query,
      } as never);

      return GlobalUID.parse('ask', payload.ask?.id as string);
    }

    /** The responder approves and answers, as "Approve" then "Answer now" do. */
    async function approveAndRun(responder: string, askId: string, matches: number) {
      await askService.approve({ userId: responder }, askId);
      nextMatches(matches);

      return resolver.runAsk(as(responder), GlobalUID.encode('ask', askId));
    }

    /** An inbound ask from the linked peer's Companion. */
    function fromPeer(request: Record<string, unknown>) {
      return peerAsk.handle({ issuer: 'https://iss.test', subject: peerSubject }, {
        askId: `corr-${uuidv7()}`.slice(0, 64),
        askerHandle: 'counts-peer',
        prompt: 'from the peer',
        request,
      } as never);
    }

    async function inboundAskIds(): Promise<string[]> {
      const rows: { id: string }[] = await dataSource.query(
        'SELECT id FROM ci.asks WHERE peer_link_id = $1 ORDER BY created_at',
        [linkId],
      );

      return rows.map((row) => row.id);
    }

    beforeAll(async () => {
      const connection = resolveConnection({ urlEnvVar: 'ASKS_TEST_DATABASE_URL' });

      if (connection == null) {
        throw new Error('databaseAvailability passed but no connection resolved');
      }

      dataSource = new DataSource({
        type: 'postgres',
        ...(connection.url != null
          ? { url: connection.url }
          : {
              host: connection.host,
              port: connection.port,
              username: connection.username,
              password: connection.password,
              database: connection.database,
            }),
        entities: [
          AskEntity,
          AskGrantEntity,
          AskAuditEntity,
          AskAnswerEntity,
          UserEntity,
          PeerLinkEntity,
          PeerAskCorrelationEntity,
          EventEntity,
        ],
        synchronize: false,
        extra: { options: '-c search_path=ci,public' },
      });

      await dataSource.initialize();

      // SHARED: this suite commits real ci.users / ci.asks rows. See
      // domains/__tests__/support/schemaLock.ts.
      schemaLock = await acquireSchemaWriteLock(dataSource, 'ask disclosure counts');

      for (const [id, name] of [
        [owner, 'CountsOwner'],
        [asker, 'CountsAsker'],
        [otherResponder, 'CountsOther'],
      ] as const) {
        await dataSource.query(
          `INSERT INTO ci.users (id, name, email, password, onboarded)
         VALUES ($1, $2, $3, 'x', true)
         ON CONFLICT (id) DO NOTHING`,
          [id, name, `counts.${name.toLowerCase()}.${id}@example.test`],
        );
      }

      await dataSource.query(
        `INSERT INTO ci.peer_links (id, owner_user_id, peer_handle, display_name, memory_endpoint,
                                  peer_issuer, peer_subject, trust_tier, status)
       VALUES ($1, $2, 'counts-peer', 'Peer', 'https://peer.test', 'https://iss.test', $3, 'peer', 'active')`,
        [linkId, owner, peerSubject],
      );

      grantService = new GrantService(
        dataSource.getRepository(AskGrantEntity),
        dataSource.getRepository(AskEntity),
        noopLogger,
      );
      answerService = new AskAnswerService(dataSource.getRepository(AskAnswerEntity), noopLogger);
      auditService = new AskAuditService(dataSource.getRepository(AskAuditEntity), noopLogger);
      askService = new AskService(
        dataSource.getRepository(AskEntity),
        dataSource.getRepository(UserEntity),
        grantService,
        auditService,
        answerService,
        dataSource,
        noopLogger,
      );

      const link = await dataSource.getRepository(PeerLinkEntity).findOneByOrFail({ id: linkId });
      peerAsk = new PeerAskService(
        { findActiveByPeerIdentity: jest.fn().mockResolvedValue([link]) } as never,
        askService,
        grantService,
        executor as never,
        answerService,
        auditService,
        dataSource.getRepository(EventEntity),
        noopLogger,
      );

      resolver = new AskResolver(
        askService as never,
        grantService as never,
        auditService as never,
        { consume: jest.fn() } as never,
        executor as never,
        answerService as never,
        {
          // The peer-link service: `runAsk` resolves the link to stamp its handle
          // and pick the tier. Only the owner holds it.
          findById: jest.fn(async (context: { userId: string }, id: string) =>
            context.userId === owner && id === linkId ? link : null,
          ),
        } as never,
        { send: jest.fn() } as never,
        {
          tierFor: jest.fn().mockResolvedValue('household'),
          listForOwner: jest.fn().mockResolvedValue([]),
          setTier: jest.fn(),
        } as never,
        {
          create: jest.fn(),
          listForAsker: jest.fn().mockResolvedValue([]),
          asksForBroadcasts: jest.fn().mockResolvedValue(new Map()),
          findForAsker: jest.fn(),
        } as never,
        { isFeatureEnabled: jest.fn().mockResolvedValue(true) } as never,
      );
    });

    afterAll(async () => {
      if (dataSource?.isInitialized) {
        // ci.ask_audit is built to outlive both parties: it has no foreign key
        // to users, and deleting an ask only nulls its ask_id. So its rows go
        // first and by hand. ON DELETE CASCADE takes the asks, answers, grants
        // and the peer link with the users.
        await dataSource.query('DELETE FROM ci.ask_audit WHERE responder_user_id = ANY($1)', [
          [owner, otherResponder],
        ]);
        await dataSource.query('DELETE FROM ci.asks WHERE peer_link_id = $1', [linkId]);
        await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1)', [[owner, asker, otherResponder]]);
        // Before `destroy()`: the lock is held on a runner from this pool.
        await schemaLock?.release();
        await dataSource.destroy();
      }
    });

    it('counts every answer once, only items that crossed as items and nothing across accounts', async () => {
      // ── The owner's asks from a local account ─────────────────────────────
      // "Do you have any…?" approved over 4 matches: the asker learns "at least one".
      const existence = await localAsk(asker, owner, {
        queryType: 'content',
        dataClass: 'photos',
        prompt: 'Any photos from the lake?',
      });
      await approveAndRun(owner, existence, 4);

      // An ask stored before the vocabulary closed, still answered as `retrieval`:
      // the two references cross.
      const { ask: legacy } = await askService.submit(
        { userId: asker },
        {
          responderUserId: owner,
          query: { queryType: 'photos', dataClass: 'photos', prompt: 'Lake photos?' },
        },
      );
      await approveAndRun(owner, legacy.id, 2);

      // Answered by a standing grant, nobody in the loop. An `auto` grant only
      // answers an ask that names a data class, so both name one.
      await grantService.create(
        { userId: owner },
        { granteeUserId: asker, queryType: 'relationship', dataClass: 'contacts', mode: 'auto' },
      );
      nextMatches(3);
      const automatic = await localAsk(asker, owner, {
        queryType: 'relationship',
        dataClass: 'contacts',
        prompt: 'Do you know Ana?',
      });

      const declined = await localAsk(asker, owner, { queryType: 'content', prompt: 'Any receipts?' });
      await resolver.declineAsk(as(owner), GlobalUID.encode('ask', declined));

      // Left to expire. Swept below, once every other ask here has ended.
      const expired = await localAsk(asker, owner, { queryType: 'content', prompt: 'Any tickets?' });

      // ── The owner's asks from the linked peer's Companion ─────────────────
      await grantService.create(
        { userId: owner },
        { granteePeerLinkId: linkId, queryType: 'content', dataClass: 'photos', mode: 'auto' },
      );
      nextMatches(5);
      const peerAuto = await fromPeer({ archetype: 'content', subject: 'the lake', dataClass: 'photos' });
      expect(peerAuto.status).toBe('answered');

      // No grant covers "do you know…?" for the peer, so it waits for the owner.
      const peerPending = await fromPeer({ archetype: 'relationship', subject: 'Ana' });
      expect(peerPending.status).not.toBe('answered');
      const [peerAutoId, peerReviewedId] = await inboundAskIds();
      await approveAndRun(owner, peerReviewedId, 1);

      // ── Another responder on the same box, asked by the same person ───────
      const elsewhere = await localAsk(asker, otherResponder, { queryType: 'content', prompt: 'Any maps?' });
      await approveAndRun(otherResponder, elsewhere, 3);

      // Only this test's ask. The sweep reads overdue asks through the
      // repository it is given, so one narrowed to that id leaves every other
      // ask in the database alone. None of them can push it out of a batch.
      const asks = dataSource.getRepository(AskEntity);
      const thisAskOnly = Object.create(asks) as typeof asks;
      thisAskOnly.find = (options) =>
        asks.find({ ...options, where: { ...(options?.where as FindOptionsWhere<AskEntity>), id: expired } });
      const afterDeadline = new Date(Date.now() + (DEFAULT_ASK_TTL_HOURS * 60 + 1) * 60 * 1000);
      expect(
        await new AskExpiryService(thisAskOnly, auditService, dataSource, noopLogger).sweep(afterDeadline),
      ).toBe(1);

      // ── The owner's card ──────────────────────────────────────────────────
      const { summaries } = await resolver.askDisclosureSummary(as(owner));
      const local = summaries.find((s) => s.askerId === GlobalUID.encode('user', asker));
      const peer = summaries.find((s) => s.peerLinkId != null);

      expect(summaries).toHaveLength(2);
      // Two the owner reviewed and one the grant answered are three answers. Only
      // the legacy retrieval sent items. The decline and the expiry are neither.
      expect(local).toMatchObject({
        total: 5,
        reviewed: 2,
        autoAnswered: 1,
        declined: 1,
        expired: 1,
        itemsDisclosed: 2,
        itemsInWindow: 2,
      });
      // The peer was told how many matched and was sent no item.
      expect(peer).toMatchObject({
        total: 2,
        reviewed: 1,
        autoAnswered: 1,
        itemsDisclosed: 0,
        itemsInWindow: 0,
      });

      // ── The owner's rows ──────────────────────────────────────────────────
      const { rows } = await resolver.askDisclosureHistory(as(owner));
      const byAsk = new Map(rows.map((row) => [GlobalUID.parse('ask', row.askId as string), row]));
      const seen = (askId: string) => {
        const row = byAsk.get(askId);

        return row && [row.outcome, row.answerForm, row.itemsShared, row.disclosedCount > 0];
      };

      expect(rows).toHaveLength(7);
      expect(seen(existence)).toEqual(['answered', 'existence', 0, true]);
      expect(seen(legacy.id)).toEqual(['answered', 'retrieval', 2, true]);
      expect(seen(automatic)).toEqual(['auto_answered', 'boolean', 0, true]);
      expect(seen(declined)).toEqual(['declined', null, 0, false]);
      expect(seen(expired)).toEqual(['expired', null, 0, false]);
      expect(seen(peerAutoId)).toEqual(['auto_answered', 'existence', 0, true]);
      expect(seen(peerReviewedId)).toEqual(['answered', 'boolean', 0, true]);
      expect(byAsk.get(peerReviewedId)?.peerHandle).toBe('counts-peer');
      // The other responder's answer is not the owner's to see.
      expect(byAsk.has(elsewhere)).toBe(false);

      // ── The other responder sees their one answer and nothing of the owner's ──
      const other = await resolver.askDisclosureHistory(as(otherResponder));
      expect(other.rows.map((row) => [GlobalUID.parse('ask', row.askId as string), row.answerForm])).toEqual([
        [elsewhere, 'existence'],
      ]);
      const otherCard = await resolver.askDisclosureSummary(as(otherResponder));
      expect(otherCard.summaries).toHaveLength(1);
      expect(otherCard.summaries[0]).toMatchObject({ total: 1, reviewed: 1, itemsDisclosed: 0 });

      // ── The asker is a party to all of it and holds no history of it ──────
      expect((await resolver.askDisclosureHistory(as(asker))).rows).toEqual([]);
      expect((await resolver.askDisclosureSummary(as(asker))).summaries).toEqual([]);
    });
  },
);
