import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import config from '../../vite.config';

/**
 * Opening the app must not ask another company for a font. That request tells it
 * which address is using Memory, and no switch stops it. So the pages load nothing
 * from another origin, the stylesheet brings the font along, and the three copies of
 * the Content-Security-Policy allow no other origin for a stylesheet or a font.
 */
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

const policySources = (path: string) =>
  [...read(path).matchAll(/\b(?:style|font)-src ([^;]*);/g)].flatMap(([, sources]) => sources.split(' '));

describe('the font', () => {
  it.each(['index.html', 'jobs-preview.html'])('%s loads nothing from another origin', (page) => {
    expect(read(page).match(/(?:href|src)="(?:https?:)?\/\/[^"]*"/g) ?? []).toEqual([]);
  });

  it.each([400, 500, 600, 700])('comes with the stylesheet in weight %i', (weight) => {
    expect(read('src/styles/index.css')).toContain(`@import "@fontsource/manrope/${weight}.css";`);
  });

  it.each(['infrastructure/gateway/nginx.conf', 'scripts/dev-stack/index.ts'])(
    'is allowed from this origin only by %s',
    (path) => {
      const sources = policySources(`../../../${path}`);

      expect(sources).toContain("'self'");
      expect(sources.filter((source) => /^https?:/.test(source))).toEqual([]);
    },
  );

  it('stays a file in the build, because the policy refuses a font inside the stylesheet', () => {
    const inline = config.build?.assetsInlineLimit;
    if (typeof inline !== 'function') {
      throw new Error('Vite puts every small font into the stylesheet');
    }

    expect(inline('manrope-greek-400-normal.woff2', Buffer.alloc(1))).toBe(false);
  });
});
