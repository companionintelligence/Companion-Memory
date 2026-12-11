import { NotFoundException } from '@nestjs/common';
import type { Response } from 'express';

import type { FeatureService } from '@ci/common/feature';

import { GraphQLController } from '../GraphQLController';

function features(enabled: boolean): FeatureService {
  return { isFeatureEnabled: jest.fn(async () => enabled) } as unknown as FeatureService;
}

function response(): Response & { setHeader: jest.Mock } {
  return { setHeader: jest.fn() } as unknown as Response & { setHeader: jest.Mock };
}

describe('GraphQLController', () => {
  it('serves the IDE as HTML when the flag is on', async () => {
    const res = response();
    const html = await new GraphQLController(features(true)).graphiql(res);

    expect(html).toContain('<html');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/html; charset=utf-8');
  });

  it('is a 404, not a page, when the flag is off (production default)', async () => {
    const res = response();

    await expect(new GraphQLController(features(false)).graphiql(res)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(res.setHeader).not.toHaveBeenCalled();
  });
});
