import { useId } from 'react';

import { useLazyQuery } from '@apollo/client/react';
import {
  getCurrentDeviceLocation,
  isDeviceLocationError,
  isIosPlatform,
  openNativeAppSettings,
} from '@ci/common';
import { Button, Spinner, cn } from '@ci/shadcn';
import { LocateFixed } from '@ci/shadcn/icons';

import { Map } from '@/components/Map';
import { gql } from '@/graphql';
import { usePinRequest } from '@/hooks/usePinRequest';

import { applyCurrentLocation, parseCoordinates, type PlaceDraft } from './placeDraft';

const REVERSE_GEOCODE = gql(`
  query ReverseGeocode($latitude: Float!, $longitude: Float!) {
    reverseGeocode(latitude: $latitude, longitude: $longitude) {
      status
      placeName
    }
  }
`);

type LocateState = 'idle' | 'locating' | 'denied' | 'failed';

interface Props {
  value: PlaceDraft;
  onChange: (next: PlaceDraft) => void;
  disabled?: boolean;
}

/**
 * One-tap "where I am" for the add-place sheet: native iOS GPS when the app
 * is running in the shell, then reverse-geocode so the address and pin match.
 *
 * The tap asks Android or the browser for the position at once, and their prompts do not say who
 * gets it, so the note under the button does.
 */
export function CurrentLocationField({ value, onChange, disabled }: Props) {
  const { state, setState, begin } = usePinRequest<PlaceDraft, LocateState>(
    value,
    value.address,
    disabled,
    'idle',
  );
  const accuracy = value.deviceFix?.accuracy;
  const [reverseGeocode] = useLazyQuery(REVERSE_GEOCODE);
  const recipientsId = useId();

  const coords = parseCoordinates(value.latitude, value.longitude);
  const locating = state === 'locating';

  const locate = async () => {
    if (disabled || locating) {
      return;
    }

    const current = begin();
    setState('locating');

    try {
      const fix = await getCurrentDeviceLocation();
      if (!current()) {
        return;
      }

      let address: string | null = null;

      try {
        const result = await reverseGeocode({
          variables: { latitude: fix.latitude, longitude: fix.longitude },
        });

        if (result.data?.reverseGeocode.status === 'OK') {
          address = result.data.reverseGeocode.placeName ?? null;
        }
      } catch {
        // A device estimate is useful even without a street name.
      }

      const latest = current();
      if (!latest) {
        return;
      }

      onChange(applyCurrentLocation(latest, { ...fix, address }));
      setState('idle');
    } catch (error) {
      if (!current()) {
        return;
      }

      setState(isDeviceLocationError(error) && error.code === 'denied' ? 'denied' : 'failed');
    }
  };

  return (
    <div className="overflow-hidden rounded-2xl border border-border/70 bg-card shadow-sm">
      {coords ? (
        <>
          <div className="relative h-44 overflow-hidden bg-muted">
            <Map
              key={`${coords.latitude},${coords.longitude}`}
              center={[coords.latitude, coords.longitude]}
              zoom={17}
              zoomEnabled={false}
            >
              <Map.Marker position={[coords.latitude, coords.longitude]} />
            </Map>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-4 py-3">
            <div>
              <p className="text-sm font-medium">
                {value.deviceFix ? 'Device location' : 'Typed coordinates'}
              </p>
              {accuracy != null && (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Estimated accuracy ±{Math.ceil(accuracy)} m
                </p>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void locate()}
              disabled={disabled || locating}
              aria-describedby={recipientsId}
            >
              {locating ? <Spinner className="h-4 w-4" /> : <LocateFixed className="h-4 w-4" />}
              {value.deviceFix ? 'Update' : 'Replace with device pin'}
            </Button>
          </div>
        </>
      ) : (
        <button
          type="button"
          onClick={() => void locate()}
          disabled={disabled || locating}
          aria-describedby={recipientsId}
          className={cn(
            'flex w-full items-center gap-4 px-4 py-4 text-left transition-colors',
            'hover:bg-muted/50 disabled:pointer-events-none disabled:opacity-60',
          )}
        >
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
            {locating ? <Spinner className="h-5 w-5" /> : <LocateFixed className="h-5 w-5" />}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">{locating ? 'Finding you…' : 'Use my location'}</p>
            <p className="text-xs text-muted-foreground">Use this device’s pin and look up its address</p>
          </div>
        </button>
      )}

      <p id={recipientsId} className="border-t border-border/60 px-4 py-3 text-xs text-muted-foreground">
        To find the address, your Companion server can send this exact position to a lookup service. By
        default this is Companion Intelligence, the maker of this app, which may pass it to an outside map
        service. Lookups are on until an administrator turns them off in Settings &gt; Privacy &gt; Place
        lookups.
      </p>

      {state === 'denied' && (
        <div className="flex flex-col gap-2 border-t border-border/60 px-4 py-3">
          <p className="text-sm text-muted-foreground">
            {isIosPlatform()
              ? 'Companion needs location access to drop this pin. Allow it in Settings, then try again.'
              : 'Location access is off. Allow it for this site, then try again.'}
          </p>
          {isIosPlatform() && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="self-start"
              onClick={() => void openNativeAppSettings()}
            >
              Open iOS Settings
            </Button>
          )}
        </div>
      )}

      {state === 'failed' && (
        <p role="status" className="border-t border-border/60 px-4 py-3 text-sm text-destructive">
          Couldn’t find your location. Try again in a moment.
        </p>
      )}
    </div>
  );
}
