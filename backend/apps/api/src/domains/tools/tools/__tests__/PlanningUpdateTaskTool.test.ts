import type { RequestContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import type { Task, TaskService } from '@ci/domains/planning/task.module';

import { PlanningUpdateTaskTool } from '../PlanningUpdateTaskTool';

import { losAngelesPlanningTime } from './losAngelesPlanningTime';

const CONTEXT = { userId: '00000000-0000-0000-0000-0000000000aa' } as RequestContext;
const TASK_ID = '11111111-1111-1111-1111-111111111111';
const PARENT_ID = '22222222-2222-2222-2222-222222222222';

function logger(): LoggerService {
  return {
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as LoggerService;
}

function makeTool(update: jest.Mock, stored: Partial<Task> | null = null) {
  const findById = jest.fn().mockResolvedValue(stored);

  return new PlanningUpdateTaskTool(
    { update, findById } as unknown as TaskService,
    losAngelesPlanningTime(),
    logger(),
  );
}

describe('PlanningUpdateTaskTool', () => {
  it('updates a task through TaskService.update with a resolved UserServiceContext', async () => {
    const updated = { id: TASK_ID, title: 'Redraft the Fenwick contract' } as Task;
    const update = jest.fn().mockResolvedValue(updated);
    const tool = makeTool(update);

    const result = await tool.execute(CONTEXT, {
      taskId: TASK_ID,
      title: 'Redraft the Fenwick contract',
      priority: 0,
      dueAt: '2026-09-20T17:00:00.000Z',
      scheduledFor: '2026-09-18',
      taskTime: '09:30',
      deferUntil: '2026-09-19',
      estimatedMinutes: 45,
      actualMinutes: 10,
      parentId: PARENT_ID,
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual(updated);
    expect(update).toHaveBeenCalledWith(
      { userId: CONTEXT.userId },
      TASK_ID,
      expect.objectContaining({
        title: 'Redraft the Fenwick contract',
        priority: 0,
        dueAt: new Date('2026-09-20T17:00:00.000Z'),
        scheduledFor: '2026-09-18',
        taskTime: '09:30',
        deferUntil: '2026-09-19',
        estimatedMinutes: 45,
        actualMinutes: 10,
        parentId: PARENT_ID,
      }),
    );
  });

  it("reads a zoneless dueAt as the owner's local time and never sends timeZone on", async () => {
    const update = jest.fn().mockResolvedValue({ id: 't1' } as unknown as Task);

    await makeTool(update).execute(CONTEXT, {
      taskId: '11111111-1111-1111-1111-111111111111',
      dueAt: '2026-07-01T09:30',
      timeZone: 'Europe/London',
    });

    const [, , patch] = update.mock.calls[0];

    // 09:30 BST (+1).
    expect(patch).toEqual({ dueAt: new Date('2026-07-01T08:30:00.000Z') });
  });

  it('omits dueAt from the patch entirely when not provided, rather than sending undefined', async () => {
    const update = jest.fn().mockResolvedValue({ id: TASK_ID } as Task);
    const tool = makeTool(update);

    await tool.execute(CONTEXT, { taskId: TASK_ID, title: 'x' });

    const [, , patch] = update.mock.calls[0];
    expect(patch).not.toHaveProperty('dueAt');
  });

  it.each([
    ['rewording a task the person typed', { title: 'y' }, 'manual', 'assistant'],
    ['describing a task the person typed', { description: 'y' }, 'manual', 'assistant'],
    ['rescheduling a task the person typed', { scheduledFor: '2026-09-18' }, 'manual', undefined],
    ['rewording a task a scan found', { title: 'y' }, 'inbox', undefined],
  ])('%s records whose words it holds now', async (_label, change, sourceKind, expected) => {
    const update = jest.fn().mockResolvedValue({ id: TASK_ID } as Task);

    await makeTool(update, { sourceKind }).execute(CONTEXT, { taskId: TASK_ID, ...change });

    expect(update.mock.calls[0][2].sourceKind).toBe(expected);
  });

  it('never sends a status field — status changes are excluded from this tool', async () => {
    const update = jest.fn().mockResolvedValue({ id: TASK_ID } as Task);
    const tool = makeTool(update);

    await tool.execute(CONTEXT, {
      taskId: TASK_ID,
      title: 'x',
      status: 'archived',
    } as unknown as Record<string, unknown>);

    const [, , patch] = update.mock.calls[0];
    expect(patch).not.toHaveProperty('status');
  });

  it('never sends a metadata field — excluded from this tool', async () => {
    const update = jest.fn().mockResolvedValue({ id: TASK_ID } as Task);
    const tool = makeTool(update);

    await tool.execute(CONTEXT, {
      taskId: TASK_ID,
      title: 'x',
      metadata: { hacked: true },
    } as unknown as Record<string, unknown>);

    const [, , patch] = update.mock.calls[0];
    expect(patch).not.toHaveProperty('metadata');
  });

  it('rejects a patch with no fields besides taskId at validation time', async () => {
    const update = jest.fn();
    const tool = makeTool(update);

    const result = await tool.execute(CONTEXT, { taskId: TASK_ID });

    expect(result.success).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects a priority outside 0-5 at validation time', async () => {
    const update = jest.fn();
    const tool = makeTool(update);

    const result = await tool.execute(CONTEXT, { taskId: TASK_ID, priority: 9 });

    expect(result.success).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects a malformed scheduledFor at validation time', async () => {
    const update = jest.fn();
    const tool = makeTool(update);

    const result = await tool.execute(CONTEXT, { taskId: TASK_ID, scheduledFor: 'next tuesday' });

    expect(result.success).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects a missing taskId at validation time', async () => {
    const update = jest.fn();
    const tool = makeTool(update);

    const result = await tool.execute(CONTEXT, { title: 'x' });

    expect(result.success).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('fails cleanly via BaseTool error handling when the execution context has no userId', async () => {
    const update = jest.fn();
    const tool = makeTool(update);

    const result = await tool.execute({} as RequestContext, { taskId: TASK_ID, title: 'x' });

    expect(result.success).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('surfaces a clear error if TaskService.update resolves null (task not found)', async () => {
    const update = jest.fn().mockResolvedValue(null);
    const tool = makeTool(update);

    const result = await tool.execute(CONTEXT, { taskId: TASK_ID, title: 'x' });

    expect(result.success).toBe(false);
    expect(result.error?.message).toBe(`Task ${TASK_ID} not found`);
  });
});

/**
 * Nothing keeps a task's old description or notes, so replacing text that is there loses it. That
 * call is labelled destructive for itself (a write key is refused it, and the autonomy dial asks
 * before it runs); every other update stays the plain write the tool is declared as.
 */
describe('PlanningUpdateTaskTool.privacyFor', () => {
  const destructive = { access: 'write', sensitivity: 'personal', destructive: true, external: false };

  function toolWith(stored: { description: string | null; notes: string | null } | null) {
    const findById = jest.fn().mockResolvedValue(stored ? ({ id: TASK_ID, ...stored } as Task) : null);
    const tool = new PlanningUpdateTaskTool(
      { update: jest.fn(), findById } as unknown as TaskService,
      losAngelesPlanningTime(),
      logger(),
    );

    return { tool, findById };
  }

  it('marks replacing non-empty notes or a non-empty description destructive', async () => {
    const { tool, findById } = toolWith({
      description: 'Call the landlord',
      notes: 'Asked about the boiler',
    });

    await expect(tool.privacyFor(CONTEXT, { taskId: TASK_ID, notes: 'done' })).resolves.toStrictEqual(
      destructive,
    );
    await expect(tool.privacyFor(CONTEXT, { taskId: TASK_ID, description: '' })).resolves.toStrictEqual(
      destructive,
    );
    expect(findById).toHaveBeenCalledWith({ userId: CONTEXT.userId }, TASK_ID);
  });

  it('leaves filling in an empty field, or resending the same text, a plain write', async () => {
    const { tool } = toolWith({ description: null, notes: 'Asked about the boiler' });

    await expect(
      tool.privacyFor(CONTEXT, { taskId: TASK_ID, description: 'Call the landlord' }),
    ).resolves.toBeUndefined();
    await expect(
      tool.privacyFor(CONTEXT, { taskId: TASK_ID, notes: 'Asked about the boiler' }),
    ).resolves.toBeUndefined();
    await expect(
      tool.privacyFor(CONTEXT, { taskId: TASK_ID, notes: 'Asked about the boiler\n' }),
    ).resolves.toBeUndefined();
  });

  it('does not look the task up for an update that touches neither field', async () => {
    const { tool, findById } = toolWith({ description: 'x', notes: 'y' });

    await expect(tool.privacyFor(CONTEXT, { taskId: TASK_ID, priority: 1 })).resolves.toBeUndefined();
    expect(findById).not.toHaveBeenCalled();
  });

  it('leaves a missing task and an invalid input unlabelled, for execute to refuse', async () => {
    const { tool } = toolWith(null);

    await expect(tool.privacyFor(CONTEXT, { taskId: TASK_ID, notes: 'x' })).resolves.toBeUndefined();
    await expect(tool.privacyFor(CONTEXT, { taskId: 'nope', notes: 'x' })).resolves.toBeUndefined();
  });
});
