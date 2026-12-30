import { useState } from 'react';

import { cn } from '@ci/shadcn';

import { saveImagery, tileOptions, useMapImagery } from './mapImagery';

/**
 * Required basemap credit in document flow, so it never covers map controls.
 *
 * The native Leaflet control is an absolute overlay and can sit on top of
 * playback. This compact footer preserves the same credit without competing
 * with anything interactive.
 */
export function MapAttribution({ className }: { className?: string }) {
  const source = useMapImagery();
  const imagery = tileOptions(source);
  const [failed, setFailed] = useState(false);

  return (
    <div
      data-testid="map-attribution"
      className={cn(
        'shrink-0 border-t border-border/40 bg-card/70 px-1.5 py-0.5 text-center text-[8px] leading-3 text-muted-foreground/70 transition-colors hover:text-muted-foreground device:text-[10px]',
        className,
      )}
    >
      <a
        href="https://leafletjs.com"
        target="_blank"
        rel="noreferrer"
        className="underline-offset-2 hover:underline"
      >
        Leaflet
      </a>{' '}
      |{' '}
      {imagery ? (
        imagery.attribution
      ) : (
        <span className="text-xs text-muted-foreground">
          Imagery off. Esri would receive areas viewed in maps and previews on this browser.
        </span>
      )}{' '}
      <button
        type="button"
        className="min-h-7 px-1.5 text-xs font-medium text-primary underline underline-offset-2 device:min-h-9"
        onClick={() => setFailed(!saveImagery(imagery ? 'off' : 'esri'))}
      >
        {imagery ? 'Turn imagery off' : 'Enable Esri imagery'}
      </button>
      {failed && (
        <span role="alert" className="text-xs">
          Could not save imagery settings.
        </span>
      )}
    </div>
  );
}
