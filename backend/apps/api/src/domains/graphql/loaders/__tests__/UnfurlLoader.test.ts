import type { UserServiceContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import { OutboundPolicyStore } from '@ci/common/outbound';
import type { UnfurlService } from '@ci/domains/embed';
import type { FileService } from '@ci/domains/files';

import { UnfurlLoader } from '../UnfurlLoader';

/**
 * The UI loads `thumbnailUrl` itself when there is no local poster, so the
 * loader is where a map image cached from a page is kept from the browser.
 */

const STATIC_MAP = 'https://maps.google.com/maps/api/staticmap?center=51.5,-0.12';

async function thumbnailFor(
  row: { thumbnailUrl: string; posterFileId?: string; canonicalUrl?: string },
  key = 'og:https://blog.example/post',
): Promise<string | null> {
  const unfurlService = {
    findByKeys: async () => new Map([[key, { status: 'ok', ...row }]]),
  } as unknown as UnfurlService;
  const fileService = {
    findByIds: async () => [{ id: 'poster-1', url: '/signed/poster-1.jpg' }],
  } as unknown as FileService;
  const logger = { setContext: jest.fn(), log: jest.fn() } as unknown as LoggerService;
  const loader = new UnfurlLoader(unfurlService, fileService, logger);

  const view = await loader.load({ userId: 'user-1' } as UserServiceContext, key);

  return view!.thumbnailUrl;
}

describe('UnfurlLoader thumbnails', () => {
  it('withholds a remote Google map image from the browser', async () => {
    await expect(thumbnailFor({ thumbnailUrl: STATIC_MAP })).resolves.toBeNull();
  });

  it('serves the local copy of one already cached', async () => {
    await expect(thumbnailFor({ thumbnailUrl: STATIC_MAP, posterFileId: 'poster-1' })).resolves.toBe(
      '/signed/poster-1.jpg',
    );
  });

  it('withholds the remote picture stored for a place link before such links were refused', async () => {
    await expect(
      thumbnailFor(
        { thumbnailUrl: 'https://lh5.googleusercontent.com/p/AF1QipPlace=w900' },
        'og:https://google.com/maps/place/Cafe',
      ),
    ).resolves.toBeNull();
  });

  it('withholds the remote picture of a link that turned out to lead to a place', async () => {
    await expect(
      thumbnailFor({
        thumbnailUrl: 'https://lh5.googleusercontent.com/p/AF1QipPlace=w900',
        canonicalUrl: 'https://www.google.com/maps/place/Cafe',
      }),
    ).resolves.toBeNull();
  });

  it('passes any other remote thumbnail through', async () => {
    await expect(thumbnailFor({ thumbnailUrl: 'https://img.example/a.jpg' })).resolves.toBe(
      'https://img.example/a.jpg',
    );
  });
});

/** With no local copy the browser asks the other site for the picture, so "off" has to cover it. */
describe('UnfurlLoader thumbnails while link previews are off', () => {
  const originalLocalOnly = process.env.CI_LOCAL_ONLY;

  afterEach(async () => {
    if (originalLocalOnly === undefined) {
      delete process.env.CI_LOCAL_ONLY;
    } else {
      process.env.CI_LOCAL_ONLY = originalLocalOnly;
    }

    await OutboundPolicyStore.configure(null);
  });

  const switchOff = () =>
    OutboundPolicyStore.applyLocal({
      key: 'link_previews',
      enabled: false,
      updatedAt: null,
      updatedBy: null,
    });
  const localOnly = () => {
    process.env.CI_LOCAL_ONLY = 'true';
  };

  it.each([
    ['switched off in Settings', switchOff],
    ['off because of CI_LOCAL_ONLY', localOnly],
  ])('withholds a remote picture and keeps the local copy, %s', async (_how, turnOff) => {
    turnOff();

    await expect(thumbnailFor({ thumbnailUrl: 'https://img.example/a.jpg' })).resolves.toBeNull();
    await expect(
      thumbnailFor({ thumbnailUrl: 'https://img.example/a.jpg', posterFileId: 'poster-1' }),
    ).resolves.toBe('/signed/poster-1.jpg');
  });
});
