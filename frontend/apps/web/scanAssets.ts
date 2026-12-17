import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import type { Plugin } from 'vite';

// Same-origin, immutable, versioned files. No CDN, remote language discovery or
// service-worker precaching of the OCR engine when a person never opens Scan.
export function scanAssets(): Plugin {
  const resolve = createRequire(import.meta.url).resolve;
  const assets = new Map([
    ['worker.min.js', 'tesseract.js/dist/worker.min.js'],
    ['tesseract-core-lstm.wasm.js', 'tesseract.js-core/tesseract-core-lstm.wasm.js'],
    ['tesseract-core-simd-lstm.wasm.js', 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js'],
    ['eng.traineddata.gz', '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz'],
  ]);
  const dir = 'assets/scan-ocr/6.0.1-6.1.2-1.0.0/';

  return {
    name: 'ci:scan-assets',
    configureServer(server) {
      for (const [name, source] of assets) {
        server.middlewares.use('/' + dir + name, (_req, res) => {
          res.setHeader(
            'Content-Type',
            name.endsWith('.js') ? 'text/javascript' : 'application/octet-stream',
          );
          res.end(readFileSync(resolve(source)));
        });
      }
    },
    generateBundle() {
      for (const [name, source] of assets) {
        this.emitFile({ type: 'asset', fileName: dir + name, source: readFileSync(resolve(source)) });
      }
    },
  };
}
