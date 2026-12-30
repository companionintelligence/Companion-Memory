import { type ReactElement, type ReactNode, useEffect, useState } from 'react';

import { AlertDialog, Collapsible, LoadingButton, Popover, Tooltip, cn } from '@ci/shadcn';
import { ChevronRight, LogOut, Monitor, Moon, Palette, Sun } from '@ci/shadcn/icons';

import { ColorPicker, useTheme } from '@/components/ThemePicker';
import { useAuth } from '@/hooks';
import { useRadioKeys } from '@/pages/SettingsPage/kit';

import { usePowerRail } from '../PowerRailContext';
import {
  RAIL_CHILD_HEIGHT,
  RAIL_CHILD_INSET,
  RAIL_LEAF_HEIGHT,
  RAIL_LEAF_INSET,
  railRowTone,
} from '../SecondaryNavigation/railRow';

const THEME_MODES = [
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'Auto', icon: Monitor },
] as const;

/**
 * Theme and log out — nested under the Self user tile.
 *
 * Settings lives with Profile / Stats / Reflections in Self's section list
 * (see selfSections.ts), not here. Repeating it under Theme would be a
 * second path to the same place.
 */
export function NavUserMenu() {
  const [, { logout }] = useAuth();
  const [confirming, setConfirming] = useState(false);
  // On the phone, logging out first tries for a few seconds to upload what is queued. The question
  // stays up meanwhile and says so: closing on the tap left nothing on screen, as if it had missed.
  const [loggingOut, setLoggingOut] = useState(false);

  const logOut = async () => {
    setLoggingOut(true);

    try {
      await logout();
    } finally {
      // Also reached still signed in, when it stops to ask about captures that have not uploaded.
      setLoggingOut(false);
      setConfirming(false);
    }
  };

  return (
    <div className="flex flex-col gap-0.5">
      <ThemeSubmenu />

      {/* Asks first. On the phone this row lands exactly where the account
          chevron that opened it was — the footer is pinned to the bottom edge
          and grows upward — so a second tap on the same spot signed two QA
          testers out by accident. Signing back in there means a trip through
          the Companion sign-in, which is not a cost to spring on a stray tap. */}
      <SubRow
        icon={<LogOut className="h-4 w-4 shrink-0" strokeWidth={1.25} />}
        label="Log out"
        onClick={() => setConfirming(true)}
      />

      <AlertDialog open={confirming} onOpenChange={(open) => !loggingOut && setConfirming(open)}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>Log out?</AlertDialog.Title>
            <AlertDialog.Description>
              You will need to log in again to get back to your memory on this device.
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel disabled={loggingOut}>Cancel</AlertDialog.Cancel>
            <LoadingButton variant="destructive" loading={loggingOut} onClick={() => void logOut()}>
              {loggingOut ? 'Logging out…' : 'Log out'}
            </LoadingButton>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog>
    </div>
  );
}

/**
 * Names an icon-only control on the collapsed rail with the tooltip every
 * other icon there carries (see `RailSubmenuRow`): on its right after the
 * rail's 600ms delay. It also shows on keyboard focus, where a `title` never
 * does. Expanded, the control shows its own words and gets no tooltip.
 *
 * `trigger` puts a Radix trigger (Popover, Collapsible) around the tooltip's
 * own, so that trigger's `data-state` wins the Slot merge
 * (docs/frontend/tooltips-and-i18n.md).
 */
function CollapsedRailTip({
  label,
  trigger = (control) => control,
  children,
}: {
  label: string;
  trigger?: (control: ReactElement) => ReactElement;
  children: ReactElement;
}) {
  const { expanded } = usePowerRail();

  if (expanded) {
    return trigger(children);
  }

  return (
    <Tooltip delayDuration={600}>
      {trigger(<Tooltip.Trigger asChild>{children}</Tooltip.Trigger>)}
      <Tooltip.Content side="right">{label}</Tooltip.Content>
    </Tooltip>
  );
}

interface SubRowProps {
  icon: ReactNode;
  label: string;
  onClick: () => void;
}

/**
 * A row inside the opened account tile — the same child row as Profile or
 * Settings beside it (`RailSubmenuRow`), as a button.
 */
function SubRow({ icon, label, onClick }: SubRowProps) {
  const { expanded } = usePowerRail();

  return (
    <CollapsedRailTip label={label}>
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        // No `w-full`: the column stretches it, less its indent. `w-full` plus
        // the indent's margin would overflow the account tile's clipped
        // collapsible, and focusing the row would scroll the whole list sideways.
        className={cn(
          'flex cursor-pointer items-center rounded-md text-left text-sm transition',
          RAIL_CHILD_HEIGHT,
          expanded ? ['gap-2', RAIL_CHILD_INSET] : 'justify-center',
          railRowTone(false),
        )}
      >
        <span className={cn('grid shrink-0 place-items-center', expanded ? 'size-4' : 'size-6')} aria-hidden>
          {icon}
        </span>
        {expanded ? <span className="truncate">{label}</span> : null}
      </button>
    </CollapsedRailTip>
  );
}

/**
 * Appearance, nested one level deeper again.
 *
 * Light/Dark/Auto stays three visible choices — a submenu that hides which mode
 * is active is worse than one that shows it — but it lives under Theme rather
 * than occupying a drawer row of its own, and the colour grid opens from here
 * instead of from the rail.
 */
function ThemeSubmenu() {
  const { themeState, setTheme } = useTheme();
  const { expanded, setHoldOpen } = usePowerRail();
  // One tab stop. The arrow keys move the choice, as in any radio group.
  const radioKeys = useRadioKeys(THEME_MODES, themeState.mode, setTheme, false);

  // The picker can go away while it is open without ever reporting a close:
  // browser Back off /self folds the Self group it sits in. Let go of the
  // rail with it, or nothing is left to release the hold.
  useEffect(() => () => setHoldOpen(false), [setHoldOpen]);

  return (
    // A column, so the indented trigger stretches the way SubRow does.
    <Collapsible className="flex flex-col">
      <CollapsedRailTip
        label="Theme"
        trigger={(control) => <Collapsible.Trigger asChild>{control}</Collapsible.Trigger>}
      >
        <button
          type="button"
          aria-label="Theme"
          className={cn(
            'flex items-center rounded-md text-left text-sm transition [&[data-state=open]>svg:last-child]:rotate-90',
            RAIL_CHILD_HEIGHT,
            expanded ? ['gap-2', RAIL_CHILD_INSET] : 'justify-center',
            railRowTone(false),
          )}
        >
          <span
            className={cn('grid shrink-0 place-items-center', expanded ? 'size-4' : 'size-6')}
            aria-hidden
          >
            <Palette className="h-4 w-4 shrink-0" strokeWidth={1.25} />
          </span>
          {expanded ? <span className="flex-1 truncate">Theme</span> : null}
          {expanded ? <ChevronRight className="h-4 w-4 shrink-0 transition-transform duration-200" /> : null}
        </button>
      </CollapsedRailTip>

      <Collapsible.Content className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
        <div className="flex flex-col gap-0.5 py-1">
          {/* One level under Theme, starting under its icon — the rail's third
              level (`RAIL_LEAF_INSET`), where Chat's threads sit under Chat.
              It runs to the rows' right edge, with tight segments, because
              that column leaves the desktop rail about 11.125rem for three
              labels; everything there is rem, so it fits at any zoom. */}
          {/* The collapsed rail is too narrow for three labels side by side: they
              ran past its edge, where a click lands on the page. There the
              choices stack as icons, named for a screen reader and a tooltip,
              so all three stay visible with the active one marked. */}
          <div className={expanded ? 'ml-7.5' : 'flex justify-center'}>
            <div
              role="radiogroup"
              aria-label="Theme"
              className={cn('flex gap-0.5 rounded-md bg-muted p-1 text-xs', !expanded && 'flex-col')}
            >
              {THEME_MODES.map((entry) => (
                <CollapsedRailTip key={entry.value} label={entry.label}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={themeState.mode === entry.value}
                    aria-label={expanded ? undefined : entry.label}
                    ref={radioKeys.ref(entry.value)}
                    tabIndex={radioKeys.tabIndex(entry.value)}
                    onKeyDown={(event) => radioKeys.onKeyDown(event, entry.value)}
                    onClick={() => setTheme(entry.value)}
                    className={cn(
                      'cursor-pointer rounded-sm transition-colors',
                      expanded ? 'flex-1 px-1.5 py-1' : 'grid size-7 place-items-center',
                      themeState.mode === entry.value
                        ? 'bg-background text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {expanded ? (
                      entry.label
                    ) : (
                      <entry.icon aria-hidden className="h-4 w-4 shrink-0" strokeWidth={1.25} />
                    )}
                  </button>
                </CollapsedRailTip>
              ))}
            </div>
          </div>

          {/* Holds an already-wide rail open while the picker is up; never widens a
              collapsed one. Widening swaps the rail's collapsed tree for the
              expanded one, which remounts this popover closed: the picker never
              opened, and with no close to report the hold, the rail stayed wide. */}
          <Popover onOpenChange={(open) => setHoldOpen(open && expanded)}>
            <CollapsedRailTip
              label="Colours"
              trigger={(control) => <Popover.Trigger asChild>{control}</Popover.Trigger>}
            >
              <button
                type="button"
                // Icon only on the collapsed rail, where the word was cut to "C…".
                aria-label={expanded ? undefined : 'Colours'}
                className={cn(
                  'flex cursor-pointer items-center gap-1.5 rounded-md text-left text-xs text-muted-foreground transition',
                  RAIL_LEAF_HEIGHT,
                  expanded ? RAIL_LEAF_INSET : 'justify-center',
                  railRowTone(false),
                )}
              >
                <Palette aria-hidden className="h-3.5 w-3.5 shrink-0" strokeWidth={1.25} />
                {expanded ? <span className="truncate">Colours</span> : null}
              </button>
            </CollapsedRailTip>
            <Popover.Content side="right" align="end" className="w-[400px] p-2 pb-0">
              <ColorPicker />
            </Popover.Content>
          </Popover>
        </div>
      </Collapsible.Content>
    </Collapsible>
  );
}
