import { PDFDocument } from 'pdf-lib';
import { createWorker, OEM, type Worker } from 'tesseract.js';

import { MAX_BYTES, MAX_PAGES, validateScan, type Scan } from './scan';

// This version must match the local runtime and English model in scanAssets.ts.
const base = '/assets/scan-ocr/6.0.1-6.1.2-1.0.0';

export async function recognizePages(
  pages: Blob[],
  signal: AbortSignal,
  progress: (page: number) => void,
): Promise<Scan> {
  if (!pages.length || pages.length > MAX_PAGES || pages.reduce((sum, p) => sum + p.size, 0) > MAX_BYTES) {
    throw new Error('size');
  }

  if (signal.aborted) {
    throw new Error('Cancelled');
  }

  const local = new URL(base, window.location.href).href;
  const doc = await PDFDocument.create({ updateMetadata: false });
  const preview: string[] = [];
  let worker: Worker | undefined;
  let stop!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    stop = () => reject(new Error('Interrupted'));
  });
  signal.addEventListener('abort', stop, { once: true });
  const timeout = window.setTimeout(stop, 180_000);
  let closed = false;
  try {
    const loading = createWorker('eng', OEM.LSTM_ONLY, {
      workerPath: local + '/worker.min.js',
      workerBlobURL: false,
      corePath: local,
      langPath: local,
      cacheMethod: 'none',
      errorHandler: stop,
    });
    void loading.then((w) => {
      if (closed) {
        void w.terminate();
      }
    }, stop);
    worker = await Promise.race([loading, interrupted]);
    for (const [index, page] of pages.entries()) {
      if (signal.aborted) {
        throw new Error('Cancelled');
      }

      progress(index + 1);
      const { data } = await Promise.race([
        worker.recognize(page, { pdfTextOnly: true }, { text: true, pdf: true }),
        interrupted,
      ]);
      if (!data.pdf?.length) {
        throw new Error('text layer');
      }

      // Preserve the original colors in a JPEG layer over the invisible OCR
      // text. Only our own worker output is parsed, never a user-supplied PDF.
      const layer = await PDFDocument.load(new Uint8Array(data.pdf));
      const [copy] = await doc.copyPages(layer, [0]);
      if (!copy) {
        throw new Error('page');
      }

      const output = doc.addPage(copy);
      const image = await doc.embedJpg(await page.arrayBuffer());
      output.drawImage(image, { x: 0, y: 0, width: output.getWidth(), height: output.getHeight() });
      preview.push(data.text.trim().slice(0, 1200));
    }

    if (signal.aborted) {
      throw new Error('Cancelled');
    }

    const bytes = await doc.save();
    const file = new File([new Uint8Array(bytes)], 'scan.pdf', { type: 'application/pdf' });
    const scan = { file, pageCount: pages.length, recognizedPages: preview.filter(Boolean).length, preview };
    validateScan(scan);

    return scan;
  } finally {
    closed = true;
    signal.removeEventListener('abort', stop);
    window.clearTimeout(timeout);
    await worker?.terminate();
  }
}
