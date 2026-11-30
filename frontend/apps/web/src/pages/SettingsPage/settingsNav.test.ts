import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SETTINGS_SECTIONS, settingsPathToProfile, visibleSettingsSections } from './settingsNav';

const isIosPlatform = vi.hoisted(() => vi.fn(() => false));
const isNativePlatform = vi.hoisted(() => vi.fn(() => false));
const isTauriPlatform = vi.hoisted(() => vi.fn(() => false));

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  isIosPlatform: () => isIosPlatform(),
  isNativePlatform: () => isNativePlatform(),
  isTauriPlatform: () => isTauriPlatform(),
}));

describe('settingsPathToProfile', () => {
  it('sends the settings root to the Self settings hub', () => {
    expect(settingsPathToProfile('/settings')).toBe('/self/settings');
    expect(settingsPathToProfile('/settings/')).toBe('/self/settings');
  });

  it('keeps the section on the Self settings page', () => {
    expect(settingsPathToProfile('/settings/appearance')).toBe('/self/settings/appearance');
    expect(settingsPathToProfile('/settings/account')).toBe('/self/settings/account');
  });
});

describe('SETTINGS_SECTIONS', () => {
  beforeEach(() => {
    isIosPlatform.mockReturnValue(false);
    isNativePlatform.mockReturnValue(false);
    isTauriPlatform.mockReturnValue(false);
  });

  it('starts with appearance', () => {
    expect(SETTINGS_SECTIONS[0]?.id).toBe('appearance');
  });

  it('hides Safari off iOS and shows it on the Memory iPhone app', () => {
    expect(visibleSettingsSections().some((section) => section.id === 'safari')).toBe(false);
    isIosPlatform.mockReturnValue(true);
    expect(visibleSettingsSections().some((section) => section.id === 'safari')).toBe(true);
  });

  it('offers the on-device model only inside a native shell', () => {
    expect(visibleSettingsSections().some((section) => section.id === 'on-device')).toBe(false);
    isNativePlatform.mockReturnValue(true);
    expect(visibleSettingsSections().some((section) => section.id === 'on-device')).toBe(true);
  });

  it('no longer lists about-you or account — they moved to the Self page', () => {
    expect(visibleSettingsSections().some((section) => section.id === 'about-you')).toBe(false);
    expect(visibleSettingsSections().some((section) => section.id === 'account')).toBe(false);
  });

  it('offers Companion account everywhere, the desktop and phone apps included', () => {
    expect(visibleSettingsSections().some((section) => section.id === 'companion-account')).toBe(true);
    isNativePlatform.mockReturnValue(true);
    expect(visibleSettingsSections().some((section) => section.id === 'companion-account')).toBe(true);
  });

  it('exposes Trust & protocols section in visible settings destinations', () => {
    expect(visibleSettingsSections().some((section) => section.id === 'protocols')).toBe(true);
  });

  it('exposes System status, on every platform, so the banner link has somewhere to land', () => {
    expect(visibleSettingsSections().some((section) => section.id === 'status')).toBe(true);
    isNativePlatform.mockReturnValue(true);
    expect(visibleSettingsSections().some((section) => section.id === 'status')).toBe(true);
  });

  it('offers App updates in Memory Desktop only, right after System status', () => {
    expect(visibleSettingsSections().some((section) => section.id === 'app-updates')).toBe(false);
    // A phone app is native but not Memory Desktop: it updates through its store.
    isNativePlatform.mockReturnValue(true);
    expect(visibleSettingsSections().some((section) => section.id === 'app-updates')).toBe(false);

    isNativePlatform.mockReturnValue(false);
    isTauriPlatform.mockReturnValue(true);
    const ids = visibleSettingsSections().map((section) => section.id);
    expect(ids.indexOf('app-updates')).toBe(ids.indexOf('status') + 1);
  });
});
