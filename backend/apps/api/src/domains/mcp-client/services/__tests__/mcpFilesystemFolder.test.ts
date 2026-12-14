import { absoluteFolder, refusedFilesystemFolder } from '../mcpFilesystemFolder';

/** As in Memory's api container: no folder here exists, unless the test says it is a symlink. */
const api = {
  cwd: '/app/backend/apps/api',
  home: '/home/node',
  realpath: (folder: string): string => {
    throw new Error(`ENOENT: ${folder}`);
  },
};

describe('absoluteFolder', () => {
  it.each([
    ['/srv/files/', '/srv/files'],
    ['//srv//files', '/srv/files'],
    ['/srv/files/../../proc', '/proc'],
    ['../../../../proc/self', '/proc/self'],
    ['notes', '/app/backend/apps/api/notes'],
    ['~', '/home/node'],
    ['~/notes/', '/home/node/notes'],
  ])('reads %s as %s, as server-filesystem does', (value, folder) => {
    expect(absoluteFolder(value, api)).toBe(folder);
  });
});

describe('refusedFilesystemFolder', () => {
  it.each([
    '/tmp',
    '/tmp/files',
    '/repo',
    '/var/lib/ci-import/files',
    '/procedures',
    '/run/other',
    '~/notes',
  ])('lets Filesystem have %s', (value) => {
    expect(refusedFilesystemFolder(value, api)).toBeNull();
  });

  it.each([
    ['/', '"/": that\'s the whole of Memory\'s container'],
    ['//', '"//" (/): that\'s the whole of Memory\'s container'],
    ['/proc', '"/proc": it is /proc, which shows every running process'],
    ['/proc/1/', '"/proc/1/" (/proc/1): it is inside /proc'],
    ['/sys/kernel', 'it is inside /sys'],
    ['/run/secrets', "it is /run/secrets, which holds Memory's keys"],
    ['/run', 'it holds /run/secrets'],
    ['/tmp/../run/secrets/', '"/tmp/../run/secrets/" (/run/secrets)'],
    ['../../../../proc', '(/proc): it is /proc'],
    ['~/../../sys', '(/sys): it is /sys'],
  ])('refuses %s', (value, reason) => {
    const refusal = refusedFilesystemFolder(value, api);

    expect(refusal).toContain(reason);
    expect(refusal).toMatch(
      /^Filesystem can't be given .+ Choose a folder outside \/proc, \/sys and \/run\/secrets\.$/,
    );
  });

  it('follows a symlink to where it leads', () => {
    const links: Record<string, string> = {
      '/var/run': '/run',
      '/var/run/secrets': '/run/secrets',
      '/dev/fd': '/proc/self/fd',
    };
    const withLinks = {
      ...api,
      realpath: (folder: string) => {
        if (links[folder]) {
          return links[folder];
        }

        throw new Error(`ENOENT: ${folder}`);
      },
    };

    expect(refusedFilesystemFolder('/var/run', withLinks)).toContain(
      '"/var/run" (/run): it holds /run/secrets',
    );
    expect(refusedFilesystemFolder('/var/run/secrets', withLinks)).toContain('it is /run/secrets');
    expect(refusedFilesystemFolder('/dev/fd', withLinks)).toContain('it is inside /proc');
  });
});
