import { GUARDS_METADATA } from '@nestjs/common/constants';

import { type RequestContext } from '@ci/common/context';
import { JwtOrApiKeyAuthGuard } from '@ci/common/guards';
import {
  AskAuditService,
  ISO_27560_DPV_SCHEMA_VERSION,
  type Iso27560ConsentReceipt,
  verifyIso27560ConsentReceipt,
} from '@ci/domains/asks';

import { GlobalUID } from '../../types/GlobalUID';
import { AskResolver } from '../AskResolver';

/**
 * ═══ THE GUARD ON THE ASKS SURFACE WAS PINNED BY NOTHING ═══
 *
 * `@UseGuards(JwtOrApiKeyAuthGuard)` on {@link AskResolver} is the only thing
 * standing between an unauthenticated request and a surface whose whole job is
 * disclosing one person's memory to another person. Deleting that one line
 * changed no test in the suite: every existing test constructs the resolver
 * directly and hands it a context, which is precisely the path a guard does not
 * sit on.
 *
 * The class-level guard is also what makes `toServiceContext(context)` safe
 * everywhere below it — every mutation and query in this resolver reads the
 * caller's identity out of a context the guard is responsible for populating,
 * and an unguarded resolver would be reading whatever the request carried.
 *
 * MUTATION-TESTED: remove the decorator and this suite goes red.
 */
describe('the Asks GraphQL surface is signed-in only', () => {
  it('carries the auth guard at CLASS level, so it covers every operation', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, AskResolver) as unknown[] | undefined;

    expect(guards).toBeDefined();
    expect(guards).toContain(JwtOrApiKeyAuthGuard);
  });

  /**
   * Class level, not per-method. A guard applied operation by operation is one
   * `@Mutation` away from a hole, and the hole is invisible: an unguarded
   * mutation behaves identically for an authenticated caller.
   */
  it.each([
    'createAsk',
    'approveAsk',
    'declineAsk',
    'runAsk',
    'sendPeerAsk',
    'createAskGrant',
    'updateAskGrant',
    'revokeAskGrant',
    'ask',
    'askAnswer',
    'askInbox',
    'askOutbox',
    'myAskGrants',
    'myAskGrantHistory',
    'askGrant',
    'askDisclosureHistory',
    'askAuditReceipt',
  ])('covers %s', (operation) => {
    // Every operation named here exists (a rename must not silently drop one
    // out of this list) and inherits the class guard, because none of them
    // declares its own.
    const method = (AskResolver.prototype as unknown as Record<string, unknown>)[operation];
    expect(typeof method).toBe('function');

    const classGuards = Reflect.getMetadata(GUARDS_METADATA, AskResolver) as unknown[];
    expect(classGuards).toContain(JwtOrApiKeyAuthGuard);
  });
});

/**
 * The disclosure history is the owner's record of what left their box. It is
 * scoped in exactly one place — `AskAuditService.listForResponder`'s
 * `where: { responderUserId: context.userId }` — and the resolver's only job is
 * to hand it the CALLER's context rather than anything else.
 *
 * Pinned here at the resolver, and against real Postgres in
 * `asks/services/__tests__/AskDeadlineAndScope.integration.spec.ts`, because a
 * mock can show the context is forwarded and only a real query can show the
 * WHERE clause excludes the other person's rows.
 */
describe('askDisclosureHistory is scoped to the caller', () => {
  it('passes the CALLER’s context to the audit service, not a bare or borrowed one', async () => {
    const auditService = { listForResponder: jest.fn().mockResolvedValue({ rows: [], truncated: false }) };
    const resolver = new AskResolver(
      {} as never,
      {} as never,
      auditService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        // The household-tier service. `resolveTier` consults it for a LOCAL
        // asker; undefined member means the default (`household`) still applies.
        tierFor: jest.fn().mockResolvedValue('household'),
        listForOwner: jest.fn().mockResolvedValue([]),
        setTier: jest.fn(),
      } as never,
      {
        // The broadcast service. `createAskBroadcast` / `myAskBroadcasts` are the
        // only callers; every other operation here never touches it.
        create: jest.fn(),
        listForAsker: jest.fn().mockResolvedValue([]),
        asksForBroadcasts: jest.fn().mockResolvedValue(new Map()),
        findForAsker: jest.fn(),
      } as never,
      { isFeatureEnabled: jest.fn().mockResolvedValue(true) } as never,
    );

    await resolver.askDisclosureHistory({ userId: 'responder-1' } as unknown as RequestContext);

    // The responder scope is the FIRST argument and does not depend on the
    // filter — a filter can only ever narrow within it.
    const [scope, filter] = auditService.listForResponder.mock.calls[0];
    expect(scope).toEqual({ userId: 'responder-1' });

    // With no input, the filter narrows on nothing: no counterparty clause is
    // even present, so it cannot be the thing that scopes the read.
    expect(filter).not.toHaveProperty('askerUserId');
    expect(filter).not.toHaveProperty('peerLinkId');
  });

  it('reads nothing at all while the feature flag is off', async () => {
    const auditService = { listForResponder: jest.fn() };
    const resolver = new AskResolver(
      {} as never,
      {} as never,
      auditService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        // The household-tier service. `resolveTier` consults it for a LOCAL
        // asker; undefined member means the default (`household`) still applies.
        tierFor: jest.fn().mockResolvedValue('household'),
        listForOwner: jest.fn().mockResolvedValue([]),
        setTier: jest.fn(),
      } as never,
      {
        // The broadcast service. `createAskBroadcast` / `myAskBroadcasts` are the
        // only callers; every other operation here never touches it.
        create: jest.fn(),
        listForAsker: jest.fn().mockResolvedValue([]),
        asksForBroadcasts: jest.fn().mockResolvedValue(new Map()),
        findForAsker: jest.fn(),
      } as never,
      { isFeatureEnabled: jest.fn().mockResolvedValue(false) } as never,
    );

    expect(
      await resolver.askDisclosureHistory({ userId: 'responder-1' } as unknown as RequestContext),
    ).toEqual({ rows: [], truncated: false });
    expect(auditService.listForResponder).not.toHaveBeenCalled();
  });

  it('gives each row the form its answer took, so a yes is not read as items sent', async () => {
    const audit = (id: string, askId: string | null, overrides: Record<string, unknown> = {}) => ({
      id,
      askId,
      askerUserId: '018f0000-0000-7000-8000-000000000003',
      peerLinkId: null,
      peerHandle: null,
      responderUserId: 'responder-1',
      query: { queryType: 'content', prompt: 'Do you have any photos from the lake?' },
      consentBasis: null,
      outcome: 'answered',
      disclosedEntities: [],
      disclosedCount: 9,
      backingEntities: [],
      createdAt: new Date('2026-12-09T10:00:00Z'),
      ...overrides,
    });
    const auditService = {
      listForResponder: jest.fn().mockResolvedValue({
        rows: [
          audit('018f0000-0000-7000-8000-0000000000a1', 'ask-yes'),
          audit('018f0000-0000-7000-8000-0000000000a2', 'ask-declined', {
            outcome: 'declined',
            disclosedCount: 0,
          }),
          audit('018f0000-0000-7000-8000-0000000000a3', null),
        ],
        truncated: false,
      }),
    };
    const answerService = { formsByAskIds: jest.fn().mockResolvedValue(new Map([['ask-yes', 'existence']])) };
    const resolver = new AskResolver(
      {} as never,
      {} as never,
      auditService as never,
      {} as never,
      {} as never,
      answerService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { isFeatureEnabled: jest.fn().mockResolvedValue(true) } as never,
    );

    const { rows } = await resolver.askDisclosureHistory({
      userId: 'responder-1',
    } as unknown as RequestContext);

    expect(answerService.formsByAskIds).toHaveBeenCalledWith(['ask-yes', 'ask-declined']);
    expect(rows.map((row) => [row.answerForm, row.itemsShared, row.disclosedCount])).toEqual([
      ['existence', 0, 9],
      [null, 0, 0],
      [null, 0, 9],
    ]);
  });
});

/**
 * The relationship card prints "2 answers · 0 items shared" from this payload:
 * answers are `autoAnswered + reviewed`, items are `itemsDisclosed`. Run through
 * the real audit service and fold, over a fake repository, so the numbers are
 * the ones the page gets for rows like the ones the database holds.
 */
describe('askDisclosureSummary counts answers apart from the items they sent', () => {
  const ASKER = '018f0000-0000-7000-8000-000000000003';
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
  const audit = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    askId: `ask-${id}`,
    askerUserId: ASKER,
    peerLinkId: null,
    peerHandle: null,
    responderUserId: 'responder-1',
    query: { queryType: 'content', prompt: 'Do you have any photos from the lake?' },
    consentBasis: null,
    outcome: 'answered',
    disclosedEntities: [],
    disclosedCount: 0,
    backingEntities: [],
    createdAt: minutesAgo(10),
    ...overrides,
  });

  async function summaryOver(rows: unknown[]) {
    const repository = { find: jest.fn().mockResolvedValue(rows) };
    const auditService = new AskAuditService(repository as never, { setContext: jest.fn() } as never);
    const resolver = new AskResolver(
      {} as never,
      {} as never,
      auditService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { isFeatureEnabled: jest.fn().mockResolvedValue(true) } as never,
    );

    const payload = await resolver.askDisclosureSummary({
      userId: 'responder-1',
    } as unknown as RequestContext);

    // Read through the caller's own rows, as the flat history is.
    expect(repository.find.mock.calls[0][0].where).toEqual({ responderUserId: 'responder-1' });

    return payload.summaries;
  }

  it('counts two yeses that sent no items as two answers and no items', async () => {
    // "Do you have any…?" approved twice: 4 matches, then 1. The asker learned
    // "at least one" both times and got no item.
    const summaries = await summaryOver([
      audit('a1', { disclosedCount: 4, createdAt: minutesAgo(5) }),
      audit('a2', { disclosedCount: 1, createdAt: minutesAgo(20) }),
    ]);

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      total: 2,
      autoAnswered: 0,
      reviewed: 2,
      itemsDisclosed: 0,
      asksInWindow: 2,
      itemsInWindow: 0,
    });
  });

  it('counts each answer once and each item it sent, and leaves a decline out of both', async () => {
    const summaries = await summaryOver([
      audit('a1', {
        outcome: 'auto_answered',
        disclosedEntities: ['entity-1', 'entity-2', 'entity-3'],
        disclosedCount: 3,
      }),
      audit('a2', { disclosedCount: 7 }),
      audit('a3', { outcome: 'declined', createdAt: minutesAgo(30) }),
    ]);

    expect(summaries[0]).toMatchObject({
      total: 3,
      autoAnswered: 1,
      reviewed: 1,
      declined: 1,
      itemsDisclosed: 3,
      itemsInWindow: 3,
    });
  });
});

describe('askAuditReceipt is responder-scoped and returns verifiable ISO 27560 + SAID proofs', () => {
  it('returns null when the feature flag is off or the id is not a valid ask-audit GlobalUID', async () => {
    const findByIdForResponder = jest.fn();
    const disabledResolver = new AskResolver(
      {} as never,
      {} as never,
      { findByIdForResponder } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { tierFor: jest.fn(), listForOwner: jest.fn(), setTier: jest.fn() } as never,
      {
        create: jest.fn(),
        listForAsker: jest.fn(),
        asksForBroadcasts: jest.fn(),
        findForAsker: jest.fn(),
      } as never,
      { isFeatureEnabled: jest.fn().mockResolvedValue(false) } as never,
    );

    const validGlobalId = GlobalUID.encode('ask-audit', '11111111-1111-4111-8111-111111111111');
    expect(
      await disabledResolver.askAuditReceipt(
        { userId: 'responder-1' } as unknown as RequestContext,
        validGlobalId,
      ),
    ).toBeNull();
    expect(findByIdForResponder).not.toHaveBeenCalled();

    const enabledResolver = new AskResolver(
      {} as never,
      {} as never,
      { findByIdForResponder } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { tierFor: jest.fn(), listForOwner: jest.fn(), setTier: jest.fn() } as never,
      {
        create: jest.fn(),
        listForAsker: jest.fn(),
        asksForBroadcasts: jest.fn(),
        findForAsker: jest.fn(),
      } as never,
      { isFeatureEnabled: jest.fn().mockResolvedValue(true) } as never,
    );

    expect(
      await enabledResolver.askAuditReceipt(
        { userId: 'responder-1' } as unknown as RequestContext,
        GlobalUID.encode('ask', '11111111-1111-4111-8111-111111111111'),
      ),
    ).toBeNull();
    expect(
      await enabledResolver.askAuditReceipt(
        { userId: 'responder-1' } as unknown as RequestContext,
        'not-base64-id!',
      ),
    ).toBeNull();
    expect(findByIdForResponder).not.toHaveBeenCalled();
  });

  it('decodes the GlobalUID, scopes lookup to the caller, and builds a verifiable ISO 27560 receipt', async () => {
    const rawAuditId = '11111111-1111-4111-8111-111111111111';
    const rawAskId = '22222222-2222-4222-8222-222222222222';
    const findByIdForResponder = jest.fn().mockResolvedValue({
      id: rawAuditId,
      askId: rawAskId,
      askerUserId: 'asker-1',
      peerLinkId: null,
      peerHandle: 'alice@example.ts.net',
      responderUserId: 'responder-1',
      query: { queryType: 'photos', prompt: 'recent trip' },
      disclosedEntities: ['entity-1'],
      disclosedCount: 1,
      consentBasis: 'owner_approved',
      outcome: 'answered',
      createdAt: new Date('2026-11-12T10:00:00Z'),
    });

    const resolver = new AskResolver(
      {} as never,
      {} as never,
      { findByIdForResponder } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { tierFor: jest.fn(), listForOwner: jest.fn(), setTier: jest.fn() } as never,
      {
        create: jest.fn(),
        listForAsker: jest.fn(),
        asksForBroadcasts: jest.fn(),
        findForAsker: jest.fn(),
      } as never,
      { isFeatureEnabled: jest.fn().mockResolvedValue(true) } as never,
    );

    const payload = await resolver.askAuditReceipt(
      { userId: 'responder-1' } as unknown as RequestContext,
      GlobalUID.encode('ask-audit', rawAuditId),
    );

    expect(findByIdForResponder).toHaveBeenCalledWith({ userId: 'responder-1' }, rawAuditId);
    expect(payload).not.toBeNull();
    expect(payload?.auditId).toBe(GlobalUID.encode('ask-audit', rawAuditId));
    expect(payload?.askId).toBe(GlobalUID.encode('ask', rawAskId));
    expect(payload?.auditSaid).toMatch(/^I[A-Za-z0-9_-]{43}$/);
    expect(payload?.receipt.d).toMatch(/^I[A-Za-z0-9_-]{43}$/);
    expect(payload?.receipt.schemaVersion).toBe('iso-27560:2023+dpv:v2');
    expect(payload?.receipt.schemaVersion).toBe(ISO_27560_DPV_SCHEMA_VERSION);
    expect(payload?.receipt.legalBasis).toBe('dpv:ExplicitConsent');
    expect(verifyIso27560ConsentReceipt(payload!.receipt as unknown as Iso27560ConsentReceipt)).toBe(true);
  });
});
