import { useEffect, useState } from 'react';

import { fetchJson } from '@ci/common';
import { Button, Input, Switch } from '@ci/shadcn';

import { isTilePath, saveImagery, useMapImagery, type ImagerySource } from '@/components/Map/mapImagery';
import { useSessionAuth } from '@/hooks';

import { SettingsGroup, SettingsNotice, SettingsRow, SettingsSection, SettingsStatus } from '../kit';

import { ModelDestinationsGroup } from './ModelDestinationsGroup';
import { serverOrigin } from './serverOrigin';

export type OutboundKey = 'crash_reports' | 'place_lookups' | 'link_previews' | 'portal_oauth';

interface OutboundPath {
  key: OutboundKey;
  enabled: boolean;
  effective: boolean;
  locked: boolean;
  lockedReason: string | null;
}

interface OutboundSettings {
  paths: OutboundPath[];
  canEdit: boolean;
  geocoding?: { provider: 'portal' | 'photon' | 'google'; origin: string | null };
}

/** What each path sends, and where. Mirrors "What leaves your appliance" in the docs. */
export const OUTBOUND_COPY: Record<OutboundKey, { label: string; sends: string }> = {
  crash_reports: {
    label: 'Crash reports',
    sends:
      'Error details (stack traces, app version) go to Sentry when something breaks. No memories, messages or file contents.',
  },
  place_lookups: {
    label: 'Place lookups',
    sends:
      'To find place names and addresses, the appliance sends place names and exact positions from your records to the service shown below. That can include where your phone is or has been. Lookups happen for things you add or import, and up to once a day for events and places where you stayed. CI Portal belongs to Companion Intelligence, the maker of this app, and may pass lookups to an outside map service. When this is off, no new lookups are sent, but names found earlier can still appear. Map imagery is controlled separately below.',
  },
  link_previews: {
    label: 'Link previews',
    sends:
      "The appliance opens the links of saved items, such as bookmarks, posts and songs, to read their title, description and picture, and looks up film and show titles on Wikidata and Wikipedia. Those sites see the link or title and the appliance's IP address. Links to Google Maps, Google Search and Waze are not opened, apart from a few rare forms. When this is off, it opens no links. Saved previews stay, but a picture that was never copied to the appliance, such as a Spotify cover, is not shown.",
  },
  portal_oauth: {
    label: 'Sign-in through Portal',
    sends:
      'Connecting Google, Microsoft and similar services starts through CI Portal. Services you already connected keep working; new ones need your own OAuth credentials.',
  },
};

const KEYS = Object.keys(OUTBOUND_COPY) as OutboundKey[];

function PlaceDestination({ geocoding }: { geocoding: OutboundSettings['geocoding'] }) {
  const name =
    geocoding?.provider === 'photon'
      ? 'Photon'
      : geocoding?.provider === 'portal'
        ? 'CI Portal'
        : geocoding?.provider === 'google'
          ? 'Google'
          : null;

  return (
    <span className="mt-1 block">
      {name ? `Configured service · ${name} · ` : ''}
      <code className="break-all text-foreground">
        {serverOrigin(geocoding?.origin) ?? 'Lookup destination unavailable'}
      </code>
    </span>
  );
}

function MapImagerySettings() {
  const source = useMapImagery();
  const [path, setPath] = useState<string>(isTilePath(source) ? source : '/map-tiles');
  const [failed, setFailed] = useState(false);
  const choose = (next: ImagerySource) => setFailed(!saveImagery(next));

  return (
    <SettingsGroup
      title="Map imagery"
      description="This browser only, including unsaved pin previews. With imagery off, pins and routes remain visible without requesting map tiles."
    >
      <SettingsRow
        label="Imagery source"
        hint="Esri receives your IP address and the areas you view. Choosing this site sends those requests to its tile service, which may use an upstream provider."
      >
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant={source === 'off' ? 'secondary' : 'outline'}
            aria-pressed={source === 'off'}
            onClick={() => choose('off')}
          >
            Off
          </Button>
          <Button
            type="button"
            size="sm"
            variant={source === 'esri' ? 'secondary' : 'outline'}
            aria-pressed={source === 'esri'}
            onClick={() => choose('esri')}
          >
            Esri World Imagery
          </Button>
        </div>
      </SettingsRow>
      <SettingsRow
        label="Tile service on this site"
        htmlFor="map-tile-path"
        hint={
          <>
            For an owner-hosted XYZ server, enter the path before <code>/{'{z}/{x}/{y}.png'}</code>. No
            external fallback.
          </>
        }
      >
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Input
            id="map-tile-path"
            className="min-w-0 flex-1 basis-36"
            value={path}
            onChange={(event) => setPath(event.target.value)}
            autoComplete="off"
          />
          <Button
            type="button"
            size="sm"
            variant={isTilePath(source) ? 'secondary' : 'outline'}
            aria-pressed={isTilePath(source) && source === path}
            disabled={!isTilePath(path)}
            onClick={() => {
              if (isTilePath(path)) {
                choose(path);
              }
            }}
          >
            Use this site
          </Button>
        </div>
        {!isTilePath(path) && (
          <SettingsStatus tone="error">
            Enter a path like /map-tiles without a host, query or trailing slash.
          </SettingsStatus>
        )}
        {isTilePath(source) && <p className="mt-1 break-all text-xs">Active tile path · {source}</p>}
        {failed && <SettingsStatus tone="error">Could not save this setting in your browser.</SettingsStatus>}
      </SettingsRow>
    </SettingsGroup>
  );
}

export function PrivacySection() {
  const { ready, headers } = useSessionAuth();
  const [settings, setSettings] = useState<OutboundSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<OutboundKey | null>(null);

  useEffect(() => {
    setSettings(null);
    setError(null);
    if (!ready) {
      return;
    }

    let active = true;
    void fetchJson<OutboundSettings>('/api/privacy/outbound', { headers })
      .then((loaded) => {
        if (active) {
          setSettings(loaded ?? null);
        }
      })
      .catch(() => {
        if (active) {
          setError('Failed to load privacy settings.');
        }
      });

    return () => {
      active = false;
    };
  }, [ready, headers]);

  const toggle = async (key: OutboundKey, enabled: boolean) => {
    setPending(key);
    setError(null);

    try {
      const next = await fetchJson<Omit<OutboundSettings, 'canEdit'>>('/api/privacy/outbound', {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, enabled }),
      });
      const paths = next?.paths;

      if (paths) {
        setSettings((prev) => (prev ? { ...prev, paths } : prev));
      }
    } catch {
      setError('Could not save that change.');
    } finally {
      setPending(null);
    }
  };

  const byKey = new Map(settings?.paths.map((path) => [path.key, path]));

  return (
    <SettingsSection
      title="Privacy"
      description="Review where models and connected apps can send your data, then manage optional connections."
    >
      {ready ? <ModelDestinationsGroup headers={headers} /> : null}

      {settings && !settings.canEdit ? (
        <SettingsNotice>
          Only an administrator can change optional connections for this appliance.
        </SettingsNotice>
      ) : null}

      <SettingsGroup
        title="Optional connections"
        description="These switches affect everyone on this appliance. Model settings and app permissions are separate."
      >
        {KEYS.map((key) => {
          const path = byKey.get(key);
          const copy = OUTBOUND_COPY[key];

          return (
            <SettingsRow
              key={key}
              label={copy.label}
              htmlFor={`outbound-${key}`}
              align="start"
              hint={
                <>
                  {copy.sends}
                  {key === 'place_lookups' && settings && <PlaceDestination geocoding={settings.geocoding} />}
                  {path?.locked ? <span className="mt-1 block">{path.lockedReason}</span> : null}
                </>
              }
              control={
                <Switch
                  id={`outbound-${key}`}
                  aria-label={copy.label}
                  checked={path?.effective ?? true}
                  disabled={!path || !settings?.canEdit || pending === key || (path.locked && !path.enabled)}
                  onCheckedChange={(checked) => void toggle(key, checked)}
                />
              }
            />
          );
        })}

        {error ? (
          <SettingsRow>
            <SettingsStatus tone="error">{error}</SettingsStatus>
          </SettingsRow>
        ) : null}
      </SettingsGroup>
      <MapImagerySettings />
    </SettingsSection>
  );
}
