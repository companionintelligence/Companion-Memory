import { DataSource, type DataSourceOptions } from 'typeorm';

import { ScratchDatabase, scratchDatabaseAvailability } from '../../__tests__/support/scratchDatabase';
import { HubPortalTokenRequirementEntity } from '../entities/HubPortalTokenRequirementEntity';
import { HubPortalTokenRequirementService } from '../services/HubPortalTokenRequirementService';

const availability = scratchDatabaseAvailability();
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[auth/HubPortalTokenRequirement.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(180_000);

describeWithDatabase("the Hub's token requirement against real PostgreSQL", () => {
  let scratch: ScratchDatabase;
  let dataSource: DataSource;
  const logger = { setContext: jest.fn(), log: jest.fn() };
  const newService = () =>
    new HubPortalTokenRequirementService(
      dataSource.getRepository(HubPortalTokenRequirementEntity),
      logger as never,
    );

  beforeAll(async () => {
    scratch = await ScratchDatabase.create({ createdBy: 'auth/HubPortalTokenRequirement.integration.spec' });
    await scratch.assertOwn();
    dataSource = new DataSource({
      ...(scratch.dataSource.options as DataSourceOptions),
      entities: [HubPortalTokenRequirementEntity],
    } as DataSourceOptions);
    await dataSource.initialize();
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }

    if (scratch) {
      await scratch.drop();
    }
  });

  it('requires nothing until the Hub says so, then keeps its last word across a restart', async () => {
    expect(await newService().mlDsaRequired()).toBe(false);

    await newService().set(true);
    expect(await newService().mlDsaRequired()).toBe(true);

    await newService().set(false);
    expect(await newService().mlDsaRequired()).toBe(false);
  });

  it('holds one row however often the Hub repeats itself, and logs only a change', async () => {
    logger.log.mockClear();
    const service = newService();

    await service.set(true);
    await service.set(true);
    await service.set(true);

    expect(await dataSource.query('SELECT ml_dsa_required FROM ci.hub_portal_token_requirement')).toEqual([
      { ml_dsa_required: true },
    ]);
    expect(logger.log).toHaveBeenCalledTimes(1);
    await expect(
      dataSource.query(
        'INSERT INTO ci.hub_portal_token_requirement (singleton, ml_dsa_required) VALUES (false, false)',
      ),
    ).rejects.toThrow(/check constraint/);
  });
});
