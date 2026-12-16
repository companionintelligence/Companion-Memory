import type { ReactNode } from 'react';

import { useDeviceLayout } from '@ci/common';
import { cn } from '@ci/shadcn';
import { ArrowRight } from '@ci/shadcn/icons';
import { Link } from 'react-router-dom';

import { SOURCES_SECTIONS, type SourcePath } from './sourcesSections';
import type { SourceCounts } from './useSourceCounts';

export type { SourcePath };

export const SOURCE_PATHS: readonly SourcePath[] = SOURCES_SECTIONS.map((section) => section.path);

export interface PathDefinition {
  readonly path: SourcePath;
  readonly to: string;
  readonly icon: ReactNode;
  readonly title: string;
  /** The honest trade-off, rendered by `PathHeader` above the path's content. */
  readonly effort: string;
  readonly gets: string;
  readonly cta: string;
}

/**
 * What each path is, what it costs, and what it gives you.
 *
 * The `effort`/`gets` pair is rendered by {@link PathHeader} at the top of the
 * path's own content, not on the tile. On the tile it made three tiles three
 * different heights and pushed the content below the fold; in the content it
 * is the answer to "what am I looking at" in the one place someone is already
 * looking, and every path reads the same way.
 */
/**
 * The pitch for each path. Route, label and icon are NOT restated here — they
 * come from {@link SOURCES_SECTIONS}, which the Power Rail's Sources submenu
 * reads from the same module. Two copies of a route is how a rail row and the
 * tile it duplicates end up pointing at different places.
 */
const PATH_PITCH: Record<SourcePath, Pick<PathDefinition, 'effort' | 'gets' | 'cta'>> = {
  connect: {
    effort: 'Sign in and choose what to sync.',
    gets: 'Regular updates. Available history varies by service.',
    cta: 'Browse services',
  },
  import: {
    effort: 'You request it from the service and wait hours or days, then it takes minutes.',
    gets: 'History from supported files in your export.',
    cta: 'Start an import',
  },
  devices: {
    effort: 'Install once, on each browser and machine you use.',
    gets: 'What you read, and what you do on your own computer — neither of which any export contains.',
    cta: 'Add a device',
  },
};

export const SOURCE_PATH_INFO: Record<SourcePath, PathDefinition> = Object.fromEntries(
  SOURCES_SECTIONS.map((section) => {
    const Icon = section.icon;

    return [
      section.path,
      {
        path: section.path,
        to: section.to,
        icon: <Icon aria-hidden className="h-7 w-7" strokeWidth={1.25} />,
        title: section.label,
        ...PATH_PITCH[section.path],
      },
    ];
  }),
) as Record<SourcePath, PathDefinition>;

interface Props {
  /** Which path is on screen, so the switch can say so. */
  active: SourcePath;
  counts: SourceCounts;
  /** The paths this appliance actually offers, in order. */
  paths: readonly SourcePath[];
}

/** What this path has to show for itself, as its tile reports it. */
function countFor(
  path: SourcePath,
  counts: SourceCounts,
): { value: number; noun: string; lowerBound?: boolean } {
  switch (path) {
    case 'connect':
      return { value: counts.connections, noun: 'connected' };
    case 'import':
      return {
        value: counts.imports,
        lowerBound: counts.importsLowerBound,
        noun: counts.imports === 1 ? 'import' : 'imports',
      };
    case 'devices':
      return { value: counts.devices, noun: counts.devices === 1 ? 'device' : 'devices' };
  }
}

/**
 * The ways data gets in, as one control.
 *
 * Three tiles of one shape: an icon, a name, and what you have of it. They used
 * to carry the pitch as well — `Effort` and `You get` — which made each tile as
 * tall as its longest sentence, gave the row three different heights, and
 * pushed the actual content below the fold. The pitch belongs where you are
 * already looking once you pick a path, so it moved into the path's own header
 * and the switch went back to being a switch.
 */
export function SourcePathTiles({ active, counts, paths }: Props) {
  const { isMobile } = useDeviceLayout();

  if (isMobile) {
    return <SourcePathSwitch active={active} counts={counts} paths={paths} />;
  }

  return (
    <section aria-label="Ways to add data" className="w-full">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {paths.map((key) => {
          const count = countFor(key, counts);

          return (
            <PathTile key={key} definition={SOURCE_PATH_INFO[key]} active={active === key} count={count} />
          );
        })}
      </div>
    </section>
  );
}

/** Each path's icon at the size a one-line segment has room for. */
const SEGMENT_ICON: Record<SourcePath, ReactNode> = Object.fromEntries(
  SOURCES_SECTIONS.map((section) => {
    const Icon = section.icon;

    return [
      section.path,
      <Icon key={section.path} aria-hidden className="h-4 w-4 shrink-0" strokeWidth={1.5} />,
    ];
  }),
) as Record<SourcePath, ReactNode>;

/**
 * The same switch on a phone: one row of segments instead of a tile per path.
 *
 * A phone stacks the tiles one per row, and because the switch stays on screen
 * while the path's content scrolls under it (see `SourcesPage`), three stacked
 * tiles pinned 374 of 814px and left the content half the screen. One row keeps
 * the switch where it was promised to be at a line's height; the count shrinks to
 * a number, with its noun kept for screen readers.
 *
 * Leave room for all three labels and their counts. The icons are decorative
 * and only appear when there is space for them beside the text.
 */
function SourcePathSwitch({ active, counts, paths }: Props) {
  return (
    <section aria-label="Ways to add data" className="@container w-full">
      <div className="flex gap-1 rounded-xl border border-border bg-muted/40 p-1">
        {paths.map((key) => {
          const definition = SOURCE_PATH_INFO[key];
          const count = countFor(key, counts);
          const isActive = active === key;

          return (
            <Link
              key={key}
              to={definition.to}
              aria-current={isActive ? 'page' : undefined}
              className={cn(
                'flex h-10 min-w-0 flex-auto items-center justify-center gap-1 rounded-lg px-0.5 text-xs font-semibold transition @sm:px-1.5 @sm:text-sm',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                isActive
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <span className="hidden @md:inline-flex">{SEGMENT_ICON[key]}</span>
              <span className="truncate">{definition.title}</span>
              {count.value > 0 ? (
                <span
                  className={cn(
                    'shrink-0 rounded-full px-1 text-xs tabular-nums',
                    isActive ? 'bg-primary-foreground/15' : 'bg-muted',
                  )}
                >
                  {count.value}
                  {count.lowerBound ? '+' : ''}
                  <span className="sr-only"> {count.noun}</span>
                </span>
              ) : null}
            </Link>
          );
        })}
      </div>
    </section>
  );
}

interface PathTileProps {
  definition: PathDefinition;
  active: boolean;
  count: { value: number; noun: string; lowerBound?: boolean };
}

function PathTile({ definition, active, count }: PathTileProps) {
  return (
    <Link
      to={definition.to}
      // `page` and not `true`: the tile IS the page you are on, and a screen
      // reader saying "current page" is the same thing the ring says visually.
      aria-current={active ? 'page' : undefined}
      className={cn(
        'group flex items-center gap-3 rounded-lg border bg-card p-4 text-left transition',
        'hover:border-primary/60 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        active ? 'border-primary ring-1 ring-primary/40' : 'border-border',
      )}
    >
      <span
        className={cn(
          'flex shrink-0 items-center justify-center rounded-md p-2',
          active ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground',
        )}
      >
        {definition.icon}
      </span>

      <span className="min-w-0 flex-1 font-semibold">{definition.title}</span>

      {count.value > 0 ? (
        <span className="text-muted-foreground shrink-0 text-xs font-medium tabular-nums">
          {count.value}
          {count.lowerBound ? '+' : ''} {count.noun}
        </span>
      ) : (
        <ArrowRight
          aria-hidden
          className="text-muted-foreground h-4 w-4 shrink-0 transition group-hover:translate-x-0.5"
        />
      )}
    </Link>
  );
}
