import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { canScanNativeDocument, scanNativeDocument } from '@ci/common/src/utils/nativeBridge';
import { afterEach, describe, expect, it, vi } from 'vitest';

const id = '11E155D0-874E-4B31-8EA2-5062AA36586D';
const webPath = `capacitor://localhost/_capacitor_file_/private/tmp/MemoryDocumentScans/${id}.pdf`;
const pdf = '%PDF-1.4\nfixture';
const result = { id, webPath, pageCount: 3, recognizedPages: 2, bytes: pdf.length };

function setup(platform = 'ios', location = 'capacitor://localhost/sources') {
  const scanner = {
    isAvailable: vi.fn().mockResolvedValue({ available: true }),
    scan: vi.fn().mockResolvedValue(result),
    releaseScan: vi.fn().mockResolvedValue(undefined),
  };
  const shell = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => platform,
      Plugins: { DocumentScanner: scanner },
    },
    location: new URL(location),
  };
  const read = vi.fn().mockResolvedValue(new Response(pdf));

  vi.stubGlobal('window', Object.assign(shell, { top: shell }));
  vi.stubGlobal('fetch', read);

  return { scanner, read };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('local scan handoff', () => {
  it('keeps web, Android and remotely hosted pages on the file picker', async () => {
    expect(await canScanNativeDocument()).toBe(false);

    for (const [platform, location] of [
      ['android', 'capacitor://localhost/'],
      ['ios', 'https://localhost/'],
      ['ios', 'capacitor://other/'],
    ]) {
      const { scanner, read } = setup(platform, location);

      expect(await canScanNativeDocument()).toBe(false);
      await expect(scanNativeDocument()).rejects.toThrow('unavailable');
      expect(scanner.scan).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    }
  });

  it('probes capability without opening the camera, and tolerates missing implementations', async () => {
    const { scanner } = setup();

    expect(await canScanNativeDocument()).toBe(true);
    scanner.isAvailable.mockRejectedValue(new Error('not implemented'));
    expect(await canScanNativeDocument()).toBe(false);
    expect(scanner.scan).not.toHaveBeenCalled();
  });

  it('returns null for cancellation, preserving camera errors without retrying', async () => {
    const { scanner, read } = setup();

    scanner.scan.mockResolvedValueOnce({ cancelled: true });
    await expect(scanNativeDocument()).resolves.toBeNull();
    scanner.scan.mockRejectedValueOnce(new Error('denied'));
    await expect(scanNativeDocument()).rejects.toThrow('denied');
    expect(read).not.toHaveBeenCalled();
    expect(scanner.releaseScan).not.toHaveBeenCalled();
  });

  it.each([0, 2, 3])(
    'reads and releases the temporary PDF with %i recognized pages',
    async (recognizedPages) => {
      const { scanner, read } = setup();

      scanner.scan.mockResolvedValueOnce({ ...result, recognizedPages });
      const scan = await scanNativeDocument();

      expect(scan?.file.type).toBe('application/pdf');
      expect(scan?.file.name).toMatch(/\.pdf$/);
      expect(await scan?.file.text()).toBe(pdf);
      expect(scan?.pageCount).toBe(3);
      expect(scan?.recognizedPages).toBe(recognizedPages);
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(webPath, {
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
      });
      expect(scanner.releaseScan).toHaveBeenCalledWith({ id });
    },
  );

  it.each([
    { webPath: 'https://example.org/scan.pdf' },
    { webPath: webPath.replace('/private/', '/../') },
    { webPath: webPath.replace(id, 'another-file') },
    { bytes: 16 * 1024 * 1024 + 1 },
    { pageCount: 13 },
    { pageCount: 0 },
    { recognizedPages: 4 },
  ])('rejects invalid metadata and releases without fetching it', async (invalid) => {
    const { scanner, read } = setup();

    scanner.scan.mockResolvedValueOnce({ ...result, ...invalid });
    await expect(scanNativeDocument()).rejects.toThrow('Invalid document');
    expect(read).not.toHaveBeenCalled();
    expect(scanner.releaseScan).toHaveBeenCalledWith({ id });
  });

  it('releases failed transfers, wrong contents and truncated files', async () => {
    const { scanner, read } = setup();

    read.mockRejectedValueOnce(new Error('interrupted'));
    read.mockResolvedValueOnce(new Response('x'.repeat(pdf.length)));
    read.mockResolvedValueOnce(new Response('%PDF-'));
    await expect(scanNativeDocument()).rejects.toThrow('interrupted');
    await expect(scanNativeDocument()).rejects.toThrow('incomplete');
    await expect(scanNativeDocument()).rejects.toThrow('incomplete');
    expect(scanner.releaseScan).toHaveBeenCalledTimes(3);
  });
});

it('registers the on-device scanner and compiles it and the PDF writer into the app', () => {
  const read = (path: string) =>
    readFileSync(fileURLToPath(new URL(`../../../ios/ios/App/${path}`, import.meta.url)), 'utf8');
  const swift = read('App/DocumentScannerPlugin.swift');
  const project = read('App.xcodeproj/project.pbxproj');

  expect(read('App/MainViewController.swift')).toContain('registerPluginInstance(DocumentScannerPlugin())');
  expect(swift).toContain('jsName = "DocumentScanner"');

  for (const method of ['isAvailable', 'scan', 'releaseScan']) {
    expect(swift).toContain(`CAPPluginMethod(name: "${method}"`);
    expect(swift).toContain(`@objc func ${method}(`);
  }

  for (const file of ['DocumentScannerPlugin.swift', 'DocumentScanPDF.swift']) {
    expect(project).toContain(`${file} in Sources */,`);
  }
});
