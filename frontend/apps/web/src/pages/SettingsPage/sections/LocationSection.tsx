import { useCallback, useEffect, useRef, useState } from 'react';

import {
  fetchJson,
  getBackgroundUpload,
  isAndroidPlatform,
  isIosPlatform,
  isNativePlatform,
  openNativeLocationSettings,
  POSITION_OUTBOX_KIND,
  setBackgroundUpload,
  useOutboxQueue,
  type BackgroundUploadState,
  type LocationTrackingMode,
} from '@ci/common';
import { AlertDialog, Button, Switch } from '@ci/shadcn';
import { RefreshCw } from '@ci/shadcn/icons';

import { useAuth, useLocationTracking } from '@/hooks';
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';

import {
  SegmentedControl,
  SettingsFacts,
  SettingsGroup,
  SettingsHint,
  SettingsNotice,
  SettingsRow,
  SettingsSection,
} from '../kit';

interface PositionStats {
  total: number;
  byProvider: Record<string, number>;
  lastFixAt: string | null;
}

/** Providers written by the device-native location source — see @ci/common deviceSources. */
const DEVICE_PROVIDERS = ['browser', 'companion-mobile'];

const MODES: Array<{
  value: LocationTrackingMode;
  label: string;
  nativeOnly?: boolean;
}> = [
  { value: 'off', label: 'Off' },
  { value: 'when_in_use', label: 'While using' },
  { value: 'always', label: 'Always', nativeOnly: true },
];

type NativePlatform = 'ios' | 'android';

/**
 * The OS-specific sentences of the background-location disclosure. The Always option only
 * exists in the native shells, so the dialog never renders on web and the record needs no
 * `web` entry. Play reviews the Android text as the background-location disclosure: it has
 * to name location data and the feature it serves, say collection goes on when the app is
 * closed or not in use (the shared first sentence does that), and must not suggest a grant
 * the app does not ask for -- there is no "Physical activity" permission behind this.
 */
const ALWAYS_COPY: Record<NativePlatform, { indicator: string; prompt: string }> = {
  ios: {
    indicator: 'On iPhone that stays quiet while you are still, with no solid blue location indicator.',
    prompt:
      'iOS asks twice: Allow While Using the App, then Always Allow. If the second prompt does not appear, use Open Settings and set Location to Always.',
  },
  android: {
    indicator:
      'On Android, location is recorded only while you are on the move. A notification shows while that is happening, which the system requires, and nothing runs while you are still.',
    prompt:
      'Android asks for notification and location access first, then opens a settings page where you choose Allow all the time. If that page does not appear, use Open Settings and set Location permission to Allow all the time.',
  },
};

function nativePlatform(): NativePlatform | null {
  if (isIosPlatform()) {
    return 'ios';
  }

  if (isAndroidPlatform()) {
    return 'android';
  }

  return null;
}

/**
 * Settings -> Location: device location tracking.
 *
 * The confirm dialogs are the **prominent disclosure** Play requires for a
 * sensitive permission (DEVICE_DATA_COMPLIANCE.md §8). Consent is an affirmative
 * tap on **"Agree"** — Play names "Allow access" and "Got it" as insufficient.
 * Declining leaves the app fully usable.
 */
export function LocationSection() {
  const [{ authToken, authenticated }] = useAuth();
  const fmt = useDateTimeFormat();
  const { mode, setMode, needsSettingsUpgrade } = useLocationTracking({ watch: false });
  const [stats, setStats] = useState<PositionStats | null>(null);
  const [pendingMode, setPendingMode] = useState<Exclude<LocationTrackingMode, 'off'> | null>(null);
  const showAlways = isNativePlatform();
  // Resolved once: the shell never changes during a session.
  const platform = nativePlatform();
  const alwaysCopy = platform ? ALWAYS_COPY[platform] : null;

  const refreshStats = useCallback(async () => {
    if (!authenticated) {
      return;
    }

    try {
      const data = await fetchJson<PositionStats>('/api/position/stats', {
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
      });
      if (data) {
        setStats(data);
      }
    } catch {
      // Stats are informational; leave the section usable without them.
    }
  }, [authToken, authenticated]);

  useEffect(() => {
    void refreshStats();
  }, [refreshStats, mode]);

  // Fixes recorded while the app was closed wait in this device's outbox until the app can
  // reach the appliance, so the stats above lag a trip until that upload lands. Show the
  // waiting count beside them, and recount as it drops: the queue refreshes while a drain
  // runs and after it, so a drop means positions just arrived.
  const { pendingByKind, refresh: refreshQueue } = useOutboxQueue();
  const waitingCount = pendingByKind[POSITION_OUTBOX_KIND] ?? 0;
  const previousWaitingRef = useRef(waitingCount);

  useEffect(() => {
    if (waitingCount < previousWaitingRef.current) {
      void refreshStats();
    }

    previousWaitingRef.current = waitingCount;
  }, [waitingCount, refreshStats]);

  // Native state, read once: only Android has a background uploader, and only it can say
  // whether the person turned it off.
  const [backgroundUpload, setBackgroundUploadState] = useState<BackgroundUploadState | null>(null);

  useEffect(() => {
    let cancelled = false;

    void getBackgroundUpload().then((state) => {
      if (!cancelled) {
        setBackgroundUploadState(state);
      }
    });

    return () => {
      cancelled = true;
    };
  }, []);

  const onToggleBackgroundUpload = (enabled: boolean) => {
    setBackgroundUploadState((current) => (current ? { ...current, enabled } : current));
    void setBackgroundUpload(enabled)
      .then(setBackgroundUploadState)
      .catch(() => {
        // The switch reflects what the phone holds, not what was asked for.
        void getBackgroundUpload().then(setBackgroundUploadState);
      });
  };

  const showBackgroundUpload = mode === 'always' && backgroundUpload?.supported === true;
  const uploadsInBackground = showBackgroundUpload && backgroundUpload.enabled;

  const trackedCount = DEVICE_PROVIDERS.reduce(
    (total, provider) => total + (stats?.byProvider?.[provider] ?? 0),
    0,
  );

  const visibleModes = MODES.filter((entry) => !entry.nativeOnly || showAlways);

  const onSelectMode = (next: LocationTrackingMode) => {
    if (next === mode) {
      return;
    }

    if (next === 'off') {
      setMode('off');

      return;
    }

    if (privilegeRank(next) <= privilegeRank(mode)) {
      setMode(next);

      return;
    }

    setPendingMode(next);
  };

  return (
    <SettingsSection
      title="Location"
      description="Track where you are so your memory can place events, photos and messages on a map."
    >
      <SettingsGroup>
        <SettingsRow
          label="Location on this device"
          hint={modeDescription(mode, showAlways)}
          help={
            showAlways
              ? undefined
              : 'Background location is on the mobile app. This device uses location only when you ask it to, such as when you add a place.'
          }
          control={
            <SegmentedControl
              label="Location tracking"
              value={mode}
              options={visibleModes}
              onChange={onSelectMode}
              className={showAlways ? 'w-72' : 'w-56'}
            />
          }
        />

        {needsSettingsUpgrade && showAlways ? (
          <SettingsRow>
            <SettingsNotice
              tone="warning"
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void openNativeLocationSettings()}
                >
                  Open Settings
                </Button>
              }
            >
              Your device didn&apos;t grant background location access. Open Settings to allow it if you want
              Companion to remember places after you leave the app.
            </SettingsNotice>
          </SettingsRow>
        ) : null}

        {showBackgroundUpload ? (
          <SettingsRow
            label="Upload in the background"
            htmlFor="location-background-upload"
            hint="Send places recorded while the app is closed to your Companion as soon as this phone can reach it. Off, they wait on this phone until you next open the app."
            control={
              <Switch
                id="location-background-upload"
                checked={backgroundUpload.enabled}
                onCheckedChange={onToggleBackgroundUpload}
              />
            }
          />
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        title="Recorded positions"
        actions={
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              refreshQueue();
              void refreshStats();
            }}
          >
            <RefreshCw aria-hidden="true" />
            Refresh stats
          </Button>
        }
      >
        <SettingsRow>
          <SettingsFacts
            items={[
              { label: 'From your devices', value: trackedCount },
              waitingCount > 0 && { label: 'Waiting to upload from this device', value: waitingCount },
              { label: 'All position fixes', value: stats ? stats.total : 'Loading…' },
              stats?.lastFixAt ? { label: 'Last fix', value: fmt.dateTime(stats.lastFixAt) } : null,
            ]}
          />
          {waitingCount > 0 ? (
            <SettingsHint data-testid="location-waiting-note">
              {uploadsInBackground
                ? 'They upload in the background once this phone can reach your Companion.'
                : 'They upload while the app is open and can reach your Companion.'}
            </SettingsHint>
          ) : null}
        </SettingsRow>
      </SettingsGroup>

      <AlertDialog
        open={pendingMode === 'when_in_use'}
        onOpenChange={(open) => !open && setPendingMode(null)}
      >
        <AlertDialog.Content className="max-h-[90dvh] overflow-y-auto">
          <AlertDialog.Header className="text-left">
            <AlertDialog.Title>Use your location while using Companion?</AlertDialog.Title>
            <AlertDialog.Description>
              <span className="block">
                Companion can use this phone&apos;s location when you ask it to, such as when you add a place.
                Nothing is recorded in the background.
              </span>
              <span className="mt-2 block">
                Your location goes to your Companion server, and Companion never uses it for ads. To find a
                place&apos;s name, that server can send the exact position to a lookup service. By default
                this is Companion Intelligence, the maker of this app, which may pass it to an outside map
                service. Lookups are on until an administrator turns them off in Settings &gt; Privacy &gt;
                Place lookups.
              </span>
              <span className="mt-2 block">You can say no and keep using the app.</span>
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
            <AlertDialog.Action
              onClick={() => {
                setMode('when_in_use');
                setPendingMode(null);
              }}
            >
              Agree
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog>

      <AlertDialog open={pendingMode === 'always'} onOpenChange={(open) => !open && setPendingMode(null)}>
        <AlertDialog.Content className="max-h-[90dvh] overflow-y-auto">
          <AlertDialog.Header className="text-left">
            <AlertDialog.Title>Remember places in the background?</AlertDialog.Title>
            <AlertDialog.Description>
              <span className="block">
                Companion collects location data to place your notes, photos and events on your map, even when
                the app is closed or not in use.
                {alwaysCopy && ` ${alwaysCopy.indicator}`}
              </span>
              {alwaysCopy && <span className="mt-2 block">{alwaysCopy.prompt}</span>}
              <span className="mt-2 block">
                Locations go to your Companion server, and Companion never uses them for ads. To find place
                names, that server can send exact positions to a lookup service. By default this is Companion
                Intelligence, the maker of this app, which may pass them to an outside map service. This can
                happen for places, photos and videos that you add, and once a day for places where you stayed.
                Lookups are on until an administrator turns them off in Settings &gt; Privacy &gt; Place
                lookups.
              </span>
              <span className="mt-2 block">
                You can stay on While using, or turn location off, and keep using Companion.
              </span>
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
            <AlertDialog.Action
              onClick={() => {
                setMode('always');
                setPendingMode(null);
              }}
            >
              Agree
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog>
    </SettingsSection>
  );
}

function privilegeRank(mode: LocationTrackingMode): number {
  if (mode === 'off') {
    return 0;
  }

  if (mode === 'when_in_use') {
    return 1;
  }

  return 2;
}

function modeDescription(mode: LocationTrackingMode, native: boolean): string {
  if (mode === 'off') {
    return 'This device is not recording location.';
  }

  if (mode === 'always' && native) {
    return 'Companion records your location in the background, including while your phone is locked or the app is closed, so it can attach places to your notes, photos and events on the map.';
  }

  return "Companion uses this device's location only when you ask it to, such as when you add a place. Nothing is recorded in the background.";
}
