import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { build } from 'vite';
import { describe, expect, it } from 'vitest';

import { scanAssets } from '../../../scanAssets';

import { SCAN_OCR_BASE } from './ocrAssets';

describe('on-device OCR assets', () => {
  it('changes the immutable path when the pinned worker, core or language changes', () => {
    const { dependencies } = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as { dependencies: Record<string, string> };
    const worker = dependencies['tesseract.js'];
    const core = dependencies['tesseract.js-core'];
    const english = dependencies['@tesseract.js-data/eng'];

    expect(worker).toBe(core);
    expect(SCAN_OCR_BASE).toBe(`/assets/scan-ocr/${worker}-${core}-${english}`);
  });

  it('ships the worker, English and all three locally selected LSTM cores', async () => {
    // Exercise the actual production plugin. The worker switches core according
    // to browser WebAssembly support. Missing relaxed SIMD breaks newer Chromium.
    const result = await build({
      configFile: false,
      envDir: false,
      publicDir: false,
      logLevel: 'error',
      plugins: [scanAssets()],
      build: {
        write: false,
        rolldownOptions: { input: fileURLToPath(new URL('./ocrAssets.ts', import.meta.url)) },
      },
    });
    const assets = [result]
      .flat()
      .flatMap((bundle) => ('output' in bundle ? bundle.output : []))
      .filter((entry) => entry.type === 'asset' && entry.source.length > 0)
      .map((entry) => '/' + entry.fileName);

    expect(assets.sort()).toEqual(
      [
        'eng.traineddata.gz',
        'tesseract-core-lstm.wasm.js',
        'tesseract-core-relaxedsimd-lstm.wasm.js',
        'tesseract-core-simd-lstm.wasm.js',
        'worker.min.js',
      ].map((name) => SCAN_OCR_BASE + '/' + name),
    );
  });
});
