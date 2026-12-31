import { build } from 'vite';
import { beforeAll, describe, expect, it, vi } from 'vitest';

/** MIT, BSD, Apache-2.0 and others ask that their text goes with every copy, and the build is one. */
describe('the licences of what the web build contains', () => {
  let licenses: string;

  beforeAll(async () => {
    // As the phone apps build it. With the service worker, the build would write into dist.
    vi.stubEnv('VITE_DISABLE_PWA', 'true');
    const { default: config } = await import('../../vite.config');
    vi.unstubAllEnvs();
    // The app's own plugins, around a page that needs two packages itself and one in a worker.
    const result = await build({
      configFile: false,
      envDir: false,
      publicDir: false,
      logLevel: 'error',
      plugins: [
        {
          name: 'small-page',
          resolveId: (id) => (id === 'small-page' ? id : undefined),
          load: (id) =>
            id === 'small-page'
              ? `import { clsx } from 'clsx'; import parse from 'html-react-parser';
                 import Decode from 'jwt-decode?worker'; console.log(clsx, parse, Decode);`
              : undefined,
        },
        config.plugins,
      ],
      worker: config.worker,
      build: { write: false, rolldownOptions: { input: 'small-page' } },
    });
    const file = [result]
      .flat()
      .flatMap((bundle) => ('output' in bundle ? bundle.output : []))
      .find((entry) => entry.fileName === 'third-party-licenses.txt');
    licenses = file?.type === 'asset' ? String(file.source) : '';
  }, 60_000);

  it.each([
    ['a package of the page', /^clsx [\d.]+ \(MIT\)\n\nMIT License\n\nCopyright \(c\) Luke Edwards/m],
    ['a package that carries files of others inside', /^html-dom-parser [\d.]+ \(MIT\)\n\nMIT License/m],
    ['a package of a worker', /^jwt-decode [\d.]+ \(MIT\)\n\nThe MIT License \(MIT\)/m],
    [
      'a package that becomes CSS',
      /^tailwindcss [\d.]+ \(MIT\)\n\nMIT License\n\nCopyright \(c\) Tailwind Labs/m,
    ],
    ['the copied scan engine', /^tesseract\.js [\d.]+ \(Apache-2\.0\)\n\n\s*Apache License/m],
    ['what the scan engine was built from', /ieee754\. BSD-3-Clause License/],
    ['the service worker', /^workbox-core [\d.]+ \(MIT\)\n\nCopyright 2018 Google LLC/m],
    ['the database helper of the service worker', /^idb [\d.]+ \(ISC\)\n\nISC License/m],
  ])('names %s with its text', (_what, expected) => {
    expect(licenses).toMatch(expected);
  });
});
