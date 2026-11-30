/**
 * The page side of telemetryEgress.spec.ts: the app's own telemetry module and the SDK it starts,
 * built into one bundle, so the client the spec inspects is the one `initTelemetry` made.
 */
import { setApiBaseUrl } from '@ci/common';
import * as Sentry from '@sentry/react';

import { captureException, initTelemetry, isTelemetryEnabled } from '../../src/lib/telemetry';

const harness = {
  /** An error made by the bundle, as the app's own are, so its stack names a built file. */
  appError: (message: string) => new Error(message),
  /** A rejection nobody handles, from the bundle: Chromium raises no `unhandledrejection` for the test's own script. */
  rejectUnhandled: (reason: unknown) => {
    void Promise.reject(reason);
  },
  setApiBaseUrl,
  initTelemetry,
  isTelemetryEnabled,
  captureException,
  flush: Sentry.flush,
  getClient: Sentry.getClient,
  getReplay: Sentry.getReplay,
};

declare global {
  interface Window {
    egress: typeof harness;
  }
}

window.egress = harness;
