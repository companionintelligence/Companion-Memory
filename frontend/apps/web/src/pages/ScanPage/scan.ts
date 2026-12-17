export const MAX_PAGES = 12;
export const MAX_BYTES = 16 * 1024 * 1024;
export const categories = ['Document', 'Receipt', 'Warranty', 'Insurance', 'Health', 'Tax', 'Home'] as const;

export interface Scan {
  file: File;
  pageCount: number;
  recognizedPages: number;
  preview?: string[];
}

export function scanName(title: string, category: string, date: string) {
  const clean = title
    .normalize('NFC')
    .replace(/[\p{C}\\/:*?"<>|]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.pdf$/i, '')
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!clean || !categories.some((item) => item === category)) {
    return null;
  }

  if (date) {
    const when = new Date(date);
    if (
      !/^\d{4}-\d\d-\d\d$/.test(date) ||
      !Number.isFinite(when.getTime()) ||
      when.toISOString().slice(0, 10) !== date
    ) {
      return null;
    }
  }

  const name = [date, category, clean].filter(Boolean).join(' - ') + '.pdf';

  return new TextEncoder().encode(name).length <= 210 ? name : null;
}

export function validateScan(scan: Scan) {
  const { file, pageCount, recognizedPages } = scan;
  if (
    file.type !== 'application/pdf' ||
    !file.size ||
    file.size > MAX_BYTES ||
    !Number.isInteger(pageCount) ||
    pageCount < 1 ||
    pageCount > MAX_PAGES ||
    !Number.isInteger(recognizedPages) ||
    recognizedPages < 0 ||
    recognizedPages > pageCount
  ) {
    throw new Error('Invalid scan');
  }
}

export function movePage<T>(pages: readonly T[], from: number, to: number): T[] {
  const copy = [...pages];
  if (from < 0 || from >= copy.length || to < 0 || to >= copy.length) {
    return copy;
  }

  const [page] = copy.splice(from, 1);
  if (page !== undefined) {
    copy.splice(to, 0, page);
  }

  return copy;
}

// Re-encode the oriented image before OCR. This also drops the original EXIF
// (including GPS) and bounds total raster memory across the page stack.
export async function preparePage(file: Blob, rotate = false): Promise<Blob> {
  if (!/^image\/(jpeg|png|webp|heic|heif)$/i.test(file.type) || file.size > MAX_BYTES) {
    throw new Error('image');
  }

  const img = new Image();
  const url = URL.createObjectURL(file);
  const canvas = document.createElement('canvas');
  try {
    img.src = url;
    await img.decode();
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (w * h < 1 || w * h > 52_000_000) {
      throw new Error('size');
    }

    const ratio = Math.min(1, 2200 / Math.max(w, h));
    const width = Math.max(1, Math.round(w * ratio));
    const height = Math.max(1, Math.round(h * ratio));
    canvas.width = rotate ? height : width;
    canvas.height = rotate ? width : height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('canvas');
    }

    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (rotate) {
      ctx.translate(height, 0);
      ctx.rotate(Math.PI / 2);
    }

    ctx.drawImage(img, 0, 0, width, height);

    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('encode'))), 'image/jpeg', 0.9),
    );
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}
