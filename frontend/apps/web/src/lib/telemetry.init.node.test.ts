/**
 * The options `initTelemetry` starts the SDK with. Errors only: nothing else the SDK can send passes through the
 * scrubber, so a build must not be able to turn it back on. tests/egress/telemetryEgress.spec.ts shows what reaches
 * the ingest host in a real browser; this holds the settings in the suite CI runs, which has none.
 */
import type { BrowserOptions } from '@sentry/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('initTelemetry', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.doUnmock('@sentry/react');
    vi.resetModules();
  });

  it('starts the SDK for error events only, whatever the build asks for', async () => {
    const init = vi.fn();
    vi.resetModules();
    vi.doMock('@sentry/react', () => ({ init, setTag: vi.fn() }));
    vi.stubEnv('VITE_SENTRY_DSN', 'https://publickey@o1.ingest.sentry.invalid/4200');
    vi.stubEnv('VITE_SENTRY_TRACES_SAMPLE_RATE', '1');
    vi.stubEnv('VITE_SENTRY_REPLAYS_SESSION_SAMPLE_RATE', '1');
    vi.stubEnv('VITE_SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE', '1');
    vi.stubEnv('VITE_SENTRY_ENABLE_LOGS', 'true');
    vi.stubEnv('VITE_SENTRY_ENABLE_METRICS', 'true');
    vi.stubGlobal('window', {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"enabled":true}')));

    const telemetry = await import('./telemetry');
    await telemetry.initTelemetry();

    expect(init).toHaveBeenCalledOnce();
    const options = init.mock.calls[0]![0] as BrowserOptions & Record<string, unknown>;

    // No integration is added, so no tracing and no replay; the SDK's defaults hold neither.
    expect(options.integrations).toBeUndefined();
    expect(options.tracesSampleRate).toBe(0);
    expect(options.replaysSessionSampleRate).toBeUndefined();
    expect(options.replaysOnErrorSampleRate).toBeUndefined();
    expect(options.beforeSendLog!({ level: 'info', message: 'x' })).toBeNull();
    expect(options.beforeSendMetric!({ type: 'counter', name: 'x', value: 1 })).toBeNull();
    expect(options.beforeBreadcrumb).toBe(telemetry.keepBreadcrumb);
    expect(options.dataCollection).toMatchObject({ userInfo: false, urlQueryParams: false, httpBodies: [] });
    // Loading ./telemetry afresh takes most of the usual 20 seconds on a busy machine.
  }, 60_000);
});
