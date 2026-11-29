import type { RequestContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import { ValidationPipe } from '@ci/common/pipes';
import type { CommunicationService, UserContextService } from '@ci/domains/memory';

import type { AgentMemoryService } from '../../services/AgentMemoryService';
import type { ForecastContextService } from '../../services/ForecastContextService';
import type { MemoryCompactionService } from '../../services/MemoryCompactionService';
import type { RecallService } from '../../services/RecallService';
import { turnSchema, type TurnDto } from '../../types';
import { MemoryController } from '../MemoryController';

/**
 * `POST /memory/turn` stores what an agent harness (OpenClaw `afterTurn`,
 * Hermes `sync_turn`) saw in one chat turn. The owner is the one talking to the
 * agent, so their message is the one they SENT and the agent's reply is the one
 * they RECEIVED. Recall prints direction as "I wrote" / "someone else wrote to
 * me", so a swapped direction hands the owner's own words to "someone else" and
 * the agent's words to the owner.
 */

const USER_ID = '00000000-0000-4000-8000-000000000001';

function makeController() {
  const created: Array<Record<string, unknown>> = [];
  const communicationService = {
    // Like the real one: one slot per id asked for, null where there is no such row.
    findByIds: jest.fn(async (_context: unknown, ids: string[]) =>
      ids.map((id) => created.find((row) => row.id === id) ?? null),
    ),
    create: jest.fn(async (_context: unknown, data: Record<string, unknown>) => {
      created.push(data);

      return data;
    }),
  } as unknown as CommunicationService;

  const controller = new MemoryController(
    undefined as unknown as UserContextService,
    undefined as unknown as RecallService,
    undefined as unknown as AgentMemoryService,
    communicationService,
    undefined as unknown as ForecastContextService,
    undefined as unknown as MemoryCompactionService,
    { setContext: () => undefined } as unknown as LoggerService,
  );

  return { controller, created };
}

describe('MemoryController POST /memory/turn', () => {
  it("stores the owner's message as outbound and the agent's reply as inbound", async () => {
    const { controller, created } = makeController();

    const result = await controller.turn({ userId: USER_ID } as RequestContext, {
      platform: 'openclaw',
      sessionId: 'session-1',
      messages: [
        { role: 'user', content: 'Please remember this for later: my snack is a cardamom bun.' },
        { role: 'assistant', content: 'Got it, I will remember that your snack is a cardamom bun.' },
      ],
    });

    expect(result).toEqual({ created: 2, skipped: 0 });
    expect(
      created.map((row) => [(row.participants_metadata as { role: string }).role, row.direction]),
    ).toEqual([
      ['user', 'outbound'],
      ['assistant', 'inbound'],
    ]);
  });

  it('records the agent as the source, so the How filter can name it', async () => {
    const { controller, created } = makeController();

    await controller.turn({ userId: USER_ID } as RequestContext, {
      platform: 'OpenClaw',
      sessionId: 'session-1',
      messages: [{ role: 'user', content: 'hello' }],
    });
    await controller.turn(
      { userId: USER_ID } as RequestContext,
      {
        sessionId: 'session-2',
        messages: [{ role: 'user', content: 'hello again' }],
      } as never,
    );

    expect(created.map((row) => [row.source_type, row.source_system, row.source_id === row.id])).toEqual([
      ['agent-turn', 'openclaw', true],
      ['agent-turn', 'agent', true],
    ]);
    expect(created.every((row) => row.category === 'agent-turn')).toBe(true);
  });
});

describe('MemoryController POST /memory/turn, which delivery is a retry', () => {
  const context = { userId: USER_ID } as RequestContext;

  /** One request as the route sees it: through the body schema, then the handler. */
  function deliver(controller: MemoryController, body: unknown) {
    return controller.turn(context, new ValidationPipe(turnSchema).transform(body) as TurnDto);
  }

  const turnOf = (...messages: Array<{ role?: string; content: string; messageId?: string }>) => ({
    platform: 'openclaw',
    sessionId: 'session-1',
    messages: messages.map((message) => ({ role: 'user', ...message })),
  });

  it('stores a delivery once when it is retried with the same messageIds', async () => {
    const { controller, created } = makeController();
    const body = turnOf(
      { content: 'yes', messageId: 'turn-7' },
      { role: 'assistant', content: 'Noted.', messageId: 'turn-7' },
    );

    await expect(deliver(controller, body)).resolves.toEqual({ created: 2, skipped: 0 });
    await expect(deliver(controller, body)).resolves.toEqual({ created: 0, skipped: 2 });

    expect(created).toHaveLength(2);
  });

  it('keeps a line that is said again in the same session under a new messageId', async () => {
    const { controller, created } = makeController();

    await expect(deliver(controller, turnOf({ content: 'yes', messageId: 'turn-1' }))).resolves.toEqual({
      created: 1,
      skipped: 0,
    });
    await expect(deliver(controller, turnOf({ content: 'yes', messageId: 'turn-2' }))).resolves.toEqual({
      created: 1,
      skipped: 0,
    });

    expect(created.map((row) => [row.content, row.thread_id])).toEqual([
      ['yes', 'session-1'],
      ['yes', 'session-1'],
    ]);
    expect(new Set(created.map((row) => row.id)).size).toBe(2);
  });

  it('keeps both copies of a line sent twice in one request under different messageIds', async () => {
    const { controller, created } = makeController();

    await expect(
      deliver(controller, turnOf({ content: 'no', messageId: 'a' }, { content: 'no', messageId: 'b' })),
    ).resolves.toEqual({ created: 2, skipped: 0 });

    expect(created).toHaveLength(2);
  });

  it('still tells different words apart when a messageId is reused', async () => {
    const { controller, created } = makeController();

    await deliver(controller, turnOf({ content: 'lights on', messageId: 'turn-1' }));
    await deliver(controller, turnOf({ content: 'lights off', messageId: 'turn-1' }));

    expect(created.map((row) => row.content)).toEqual(['lights on', 'lights off']);
  });

  it('skips a repeat from a caller that sends no messageId, as before', async () => {
    const { controller, created } = makeController();

    await expect(deliver(controller, turnOf({ content: 'yes' }))).resolves.toEqual({
      created: 1,
      skipped: 0,
    });
    await expect(deliver(controller, turnOf({ content: 'yes' }))).resolves.toEqual({
      created: 0,
      skipped: 1,
    });

    expect(created).toHaveLength(1);
  });

  it('mints the same row ids as before for messages with no messageId', async () => {
    // Taken from the code before `messageId` existed. A change here makes every
    // re-sent transcript write a second copy of rows that are already stored.
    const { controller, created } = makeController();

    await deliver(controller, turnOf({ content: 'yes' }, { role: 'assistant', content: 'Noted.' }));
    await deliver(controller, { messages: [{ role: 'user', content: 'yes' }] });

    expect(created.map((row) => row.id)).toEqual([
      '6d570445-0ae0-88a2-a9a2-509286268fe3',
      'a0e5ac30-e2ca-8a16-b9e9-7896735730b9',
      'f04c86d1-95f0-8f06-9ab4-45649e46eda1',
    ]);
  });

  it('does not match a message with a messageId to a row stored without one', async () => {
    // The two are different identities, so a caller has to name a line the same
    // way every time it sends it, a later flush of the whole session included.
    const { controller, created } = makeController();

    await deliver(controller, turnOf({ content: 'yes' }));
    await expect(deliver(controller, turnOf({ content: 'yes', messageId: 'turn-1' }))).resolves.toEqual({
      created: 1,
      skipped: 0,
    });

    expect(created).toHaveLength(2);
  });
});
