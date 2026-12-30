import { expect, test } from './fixtures/authenticated';

test('paper guide recognizes a sample locally and sends a PDF only after consent', async ({
  page,
  baseURL,
}) => {
  // Only the disposable local fixture can receive test records, even if an
  // operator has E2E_BASE_URL pointing at an appliance.
  const host = new URL(baseURL ?? 'http://localhost:5173').hostname;
  test.skip(
    !['localhost', '127.0.0.1', '[::1]'].includes(host),
    'Only create synthetic records on the local stack.',
  );
  test.setTimeout(120_000);
  const uploads: string[] = [];
  const remoteOCR: string[] = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.pathname === '/api/files/upload' && req.method() === 'POST') {
      uploads.push(url.pathname);
    }

    if (/scan-ocr|tesseract|traineddata|worker.min.js/.test(url.pathname) && url.hostname !== host) {
      remoteOCR.push(url.hostname);
    }
  });
  await page.goto('/uncloud');
  await page.getByRole('link', { name: /Paper records/ }).click();
  await page.getByRole('link', { name: 'Scan a document' }).click();
  await expect(page.getByRole('heading', { name: 'Scan a document' })).toBeVisible();

  const image = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1150;
    canvas.height = 720;
    const g = canvas.getContext('2d')!;
    g.fillStyle = 'white';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = 'black';
    g.font = 'bold 65px Arial';
    g.fillText('Garden receipt', 100, 180);
    g.font = '48px Arial';
    g.fillText('Bicycle repair parts', 100, 330);
    g.fillText('Order number 87243', 100, 460);

    return canvas.toDataURL('image/png').split(',')[1];
  });
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Choose photos' }).click();
  await (
    await chooser
  ).setFiles({ name: 'garden.png', mimeType: 'image/png', buffer: Buffer.from(image!, 'base64') });
  await page.getByRole('button', { name: 'Review PDF' }).click();
  await expect(page.getByRole('heading', { name: 'Review your PDF' })).toBeVisible({ timeout: 60_000 });
  await page.getByText('Page 1 · Read text sample').click();
  await expect(page.getByText(/Garden receipt/i)).toBeVisible();
  expect(remoteOCR).toEqual([]);
  const save = page.getByRole('button', { name: 'Save to Memory' });
  await page.getByLabel('Document title').fill('Paper check');
  await expect(save).toBeDisabled();
  await page.getByRole('checkbox', { name: /Send this PDF/ }).check();
  expect(uploads).toEqual([]);
  const receipt = page.waitForResponse(
    (res) => new URL(res.url()).pathname === '/api/files/upload' && res.request().method() === 'POST',
  );
  await save.click();
  expect((await receipt).ok()).toBe(true);
  await expect(page.getByRole('heading', { name: 'Saved to Memory' })).toBeVisible();
  expect(uploads).toHaveLength(1);
  await expect(page.getByRole('button', { name: 'Check backup status' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('ci.memoryUploadQueue.v1'))).toBeNull();
});
