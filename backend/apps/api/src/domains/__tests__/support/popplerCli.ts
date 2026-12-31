import { spawnSync } from 'node:child_process';

/**
 * Is poppler's `pdftotext` on PATH? The suites that read a real PDF ask, and a machine without it skips them
 * (same convention as the vips-gated suites).
 *
 * The appliance image ships poppler's. Git for Windows brings Xpdf's, which has no `-tsv` and lays a page out
 * differently, so only poppler's gives what the Hulu and Disney+ parsers expect. What `-v` prints tells them apart.
 */
export function popplerOnPath(): boolean {
  const { stdout, stderr } = spawnSync('pdftotext', ['-v'], { encoding: 'utf8' });

  return /poppler/i.test(`${stdout}${stderr}`);
}
