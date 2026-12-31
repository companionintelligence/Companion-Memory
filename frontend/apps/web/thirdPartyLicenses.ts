import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import type { Plugin } from 'vite';

const LICENSES_FILE = 'third-party-licenses.txt';

/** One file of each package that the build copies (see scanAssets.ts), so that no bundle names it. */
const COPIED = [
  'tesseract.js/dist/worker.min.js',
  'tesseract.js-core/tesseract-core-lstm.wasm.js',
  '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
];

/** The folder of the package that a module belongs to, then the package's name. */
const PACKAGE = /^\0?(.*[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+))[\\/]/;

/**
 * Puts the licence texts of the packages that the build contains into the build, as those licences
 * ask. The phone apps ship the same build. Vite's own `build.license` leaves out the workers and
 * the packages that are only copied or turned into CSS.
 */
export function thirdPartyLicenses(): { page: Plugin; worker: Plugin } {
  const texts = new Map<string, Set<string>>();

  const add = (id: string) => {
    let [, dir, name] = PACKAGE.exec(id) ?? [];

    // A package can carry files of others inside, in a node_modules of its own and without their package.json.
    while (dir && !existsSync(path.join(dir, 'package.json'))) {
      [, dir, name] = PACKAGE.exec(path.dirname(dir)) ?? [];
    }

    if (!dir || name.startsWith('@companionintelligence')) {
      return;
    }

    if (!texts.has(dir)) {
      const files = readdirSync(dir, { withFileTypes: true }).filter(
        (file) => file.isFile() && /^(licen[cs]e|copying|notice)/i.test(file.name),
      );
      texts.set(dir, new Set(files.map((file) => path.join(dir, file.name))));
    }

    // Webpack writes the notices of what it packed into a file beside it.
    const packed = `${id.replace(/^\0|\?.*$/g, '')}.LICENSE.txt`;

    if (existsSync(packed)) {
      texts.get(dir)?.add(packed);
    }
  };

  const describe = ([dir, files]: [string, Set<string>]) => {
    const { name, version, license } = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      license?: unknown;
    };
    const title = `${name} ${version}${typeof license === 'string' ? ` (${license})` : ''}`;

    return [title, ...[...files].map((file) => readFileSync(file, 'utf8').trim())].join('\n\n');
  };

  return {
    worker: {
      name: 'ci:worker-licenses',
      generateBundle() {
        [...this.getModuleIds()].forEach(add);
      },
    },
    page: {
      name: 'ci:third-party-licenses',
      // The workers are finished by now: they are built while the page's modules load.
      generateBundle() {
        const { resolve } = createRequire(import.meta.url);
        // The packages that the stylesheet takes in: CSS, fonts and Tailwind plugins. No bundle names them either.
        const css = readFileSync(resolve('./src/styles/index.css'), 'utf8');
        const inStylesheet = [...css.matchAll(/^@(?:import|plugin) "([^".][^"]*)"/gm)].map(([, id]) => id);
        // The PWA plugin's tool makes the service worker after the bundles. All of Workbox has one licence text.
        const workbox = createRequire(createRequire(resolve('vite-plugin-pwa')).resolve('workbox-build'));
        const inServiceWorker = [
          workbox.resolve('workbox-core'),
          createRequire(workbox.resolve('workbox-expiration')).resolve('idb'),
        ];
        [
          ...this.getModuleIds(),
          ...[...COPIED, ...inStylesheet].map((id) => resolve(id)),
          ...inServiceWorker,
        ].forEach(add);
        const packages = [...new Set([...texts].map(describe))].sort();

        this.emitFile({
          type: 'asset',
          fileName: LICENSES_FILE,
          source: [
            'Companion Memory contains the packages below, each with the licence text it comes with.',
            ...packages,
          ].join(`\n\n${'-'.repeat(80)}\n\n`),
        });
      },
    },
  };
}
