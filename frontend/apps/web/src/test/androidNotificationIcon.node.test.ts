import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const android = new URL('../../../android/', import.meta.url);

describe("the Android app's own notifications", () => {
  it("show Memory's status icon, which the plugin replaces with a general one when it is missing", () => {
    const config = readFileSync(new URL('capacitor.config.ts', android), 'utf8');
    const icon = /LocalNotifications: \{[^}]*smallIcon: '([^']+)'/.exec(config)?.[1];

    expect(icon).toBe('ic_stat_memory');
    expect(
      existsSync(new URL(`android/app/src/main/res/drawable-xhdpi/${icon}.png`, android)),
      'the drawable',
    ).toBe(true);
  });
});
