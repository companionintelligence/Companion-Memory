import { ImportRunService } from '../ImportRunService';

describe('Import history outcomes', () => {
  it('reports record and file outcomes independently for one owner-scoped page', async () => {
    const page = {
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: async () => [{ id: 'partial' }, { id: 'no-media' }, { id: 'queued' }],
    };
    const query = jest.fn(async (sql: string) =>
      sql.includes('GROUP BY run_id')
        ? [
            { run_id: 'partial', records: '216', skipped: '4', issues: '2', without_details: '12' },
            { run_id: 'no-media', records: '1', skipped: '0', issues: null, without_details: null },
          ]
        : [],
    );
    const dataSource = { getRepository: () => ({ createQueryBuilder: () => page }), query };
    const service = new ImportRunService(
      dataSource as never,
      {} as never,
      {} as never,
      { setContext: jest.fn() } as never,
    );

    expect(await service.listRuns({ userId: 'owner' })).toMatchObject([
      { id: 'partial', records: 216, skippedRecords: 4, fileIssues: 2, photosWithoutDetails: 12 },
      { id: 'no-media', records: 1, skippedRecords: 0, fileIssues: null, photosWithoutDetails: null },
      { id: 'queued', records: 0, skippedRecords: null, fileIssues: null, photosWithoutDetails: null },
    ]);
    expect(page.where).toHaveBeenCalledWith('run.user_id = :userId', { userId: 'owner' });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("detail #>> '{summary,dropped}'"), [
      ['partial', 'no-media', 'queued'],
    ]);
    expect(query.mock.calls[0][0]).toContain("kind = 'media' AND status = 'completed'");
    expect(query.mock.calls[0][0]).not.toContain('staged_items');
  });
});
