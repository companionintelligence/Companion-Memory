import { STAGE_IDS } from '../constants';
import { stageHeldByOutboundPolicy } from '../outboundHolds';

describe('stages held in local-only mode (CI_LOCAL_ONLY=true)', () => {
  const original = process.env.CI_LOCAL_ONLY;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.CI_LOCAL_ONLY;
    } else {
      process.env.CI_LOCAL_ONLY = original;
    }
  });

  it('holds the link preview stage, which starts again once the mode is lifted', () => {
    process.env.CI_LOCAL_ONLY = 'true';
    expect(stageHeldByOutboundPolicy(STAGE_IDS.ENRICH_UNFURL)).toBe('link_previews');

    delete process.env.CI_LOCAL_ONLY;
    expect(stageHeldByOutboundPolicy(STAGE_IDS.ENRICH_UNFURL)).toBeNull();
  });

  it.each([STAGE_IDS.ENRICH_GEOCODE, STAGE_IDS.ENRICH_EVENT_REVERSE, STAGE_IDS.ENRICH_POSITION_REVERSE])(
    'does not hold %s, which looks places up',
    (stageId) => {
      process.env.CI_LOCAL_ONLY = 'true';

      expect(stageHeldByOutboundPolicy(stageId)).toBeNull();
    },
  );
});
