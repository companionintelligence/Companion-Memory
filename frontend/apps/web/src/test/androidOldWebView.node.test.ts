import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { resolveConfig } from 'vite';
import { describe, expect, it, vi } from 'vitest';

import config from '../../vite.config';

/**
 * The Android app runs in the phone's own WebView, which can be years older than the browsers the web
 * build supports. Before Chrome 94 it cannot even read the app's script, so nothing hid the splash screen
 * and the app looked frozen. Capacitor compares the version first and shows `errorPath` instead, but only
 * when both settings are there: its own minimum is 60, and without a page it writes a log line.
 */
const capacitorConfig = readFileSync(
  new URL('../../../android/capacitor.config.ts', import.meta.url),
  'utf8',
);

describe('the Android app on an old WebView', () => {
  it('needs the oldest Chrome the web build supports', async () => {
    const { build } = await resolveConfig({ build: config.build, configFile: false }, 'build');
    const minimum = /minWebViewVersion: (\d+)/.exec(capacitorConfig)?.[1];

    expect(build.target).toContain(`chrome${minimum}`);
  });

  it('shows a page that is in the web bundle and that an old WebView can read', () => {
    const page = new URL(
      `../../public/${/errorPath: '([^']+)'/.exec(capacitorConfig)?.[1]}`,
      import.meta.url,
    );

    expect(existsSync(page), page.pathname).toBe(true);

    const html = readFileSync(page, 'utf8');

    expect(html).toContain('Update Android System WebView');
    expect(html).not.toMatch(/type="module"|<link|src=|=>|\b(?:const|let)\s|var\(--/);
  });

  it('leaves the app on Back, which the app ignores while no page listens', () => {
    const html = readFileSync(new URL('../../public/webview-update.html', import.meta.url), 'utf8');
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
    const App = { addListener: vi.fn(), minimizeApp: vi.fn() };
    const Capacitor = { Plugins: { App } };

    runInNewContext(script, { window: { Capacitor }, Capacitor });
    expect(App.addListener).toHaveBeenCalledWith('backButton', expect.any(Function));
    expect(App.minimizeApp).not.toHaveBeenCalled();
    App.addListener.mock.calls[0][1]();
    expect(App.minimizeApp).toHaveBeenCalledTimes(1);

    // In a browser, where there is no app, the script does nothing.
    expect(() => runInNewContext(script, { window: {} })).not.toThrow();
  });

  it('starts with dark status icons, because that page and the start screen are white', () => {
    const statusBar = /StatusBar: \{([\s\S]*?)\n {4}\}/.exec(capacitorConfig)?.[1];

    expect(statusBar).toContain("backgroundColor: '#ffffff'");
    // Capacitor's LIGHT is for a light bar: dark icons.
    expect(statusBar).toContain("style: 'LIGHT'");
  });
});
