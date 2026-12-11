import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { Portal, buildApiUrl, useDeviceLayout, usePageTitle } from '@ci/common';
import { IconButton, ScrollArea } from '@ci/shadcn';
import { Braces, ExternalLink, X } from '@ci/shadcn/icons';
import { useTranslation } from 'react-i18next';
import { NavLink, Navigate, useLocation, useNavigate } from 'react-router-dom';

import { useFeatures } from '@/common/feature';
import { appHomePath } from '@/lib/appHome';

import { settingsPathToProfile, visibleSettingsSections } from './settingsNav';
import { SettingsSectionBody } from './SettingsSections';

/** The app layout's slot for full-window overlays, which Settings renders into. */
const OVERLAY_SLOT = 'overlay-modal';

/** An open Radix popover, dialog, alert dialog, menu or select list. */
const OPEN_LAYER = ['dialog', 'alertdialog', 'menu', 'listbox']
  .map((role) => `[role="${role}"][data-state="open"]`)
  .join(', ');

/** The toaster's list, which sits outside the app layout and keeps its own keyboard access while Settings is open. */
const TOASTER = '[data-sonner-toaster]';

/** What Tab can land on. Hidden form inputs Radix renders behind its controls carry tabindex -1. */
const TABBABLE = [
  'a[href]',
  'button',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  'summary',
  'iframe',
  '[tabindex]',
  '[contenteditable]:not([contenteditable="false"])',
].join(', ');

function tabbablesIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter(
    (el) =>
      el.tabIndex >= 0 &&
      // `:disabled` also covers a control inside a disabled fieldset, which the browser skips too.
      !el.matches(':disabled') &&
      !el.closest('[inert], [hidden]') &&
      // Not drawn (a collapsed section, `display: none`) or `visibility: hidden`, which Tab skips as well. Browsers
      // without the check count everything.
      (typeof el.checkVisibility !== 'function' ||
        el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true })),
  );
}

const navLinkClass = ({ isActive }: { isActive: boolean }) =>
  [
    'flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors w-full text-left whitespace-nowrap',
    isActive
      ? 'bg-accent text-accent-foreground font-medium'
      : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
  ].join(' ');

export function SettingsPage() {
  usePageTitle('Settings - Companion Memory');

  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const { isMobile } = useDeviceLayout();
  const { isFeatureEnabled } = useFeatures();
  const backgroundLocation = (
    location.state as { backgroundLocation?: { pathname: string; search: string; hash: string } } | null
  )?.backgroundLocation;

  // Set when Settings is closed back to the page behind it, the only time focus goes back to what opened it. A link
  // inside Settings to another page (View jobs, Manage sources) leaves focus to that page.
  const returningRef = useRef(false);
  const backgroundRef = useRef(backgroundLocation);

  backgroundRef.current = backgroundLocation;

  const handleClose = useCallback(() => {
    returningRef.current = true;
    navigate(backgroundLocation ?? appHomePath());
  }, [backgroundLocation, navigate]);

  // Settings is a modal window over a dimmed page, so it is announced as one and keeps the keyboard. Focus moves into
  // it when it opens. Tab and Shift+Tab go round its own controls instead of on to the search box and the rail behind
  // it. Focus goes back to what opened it when it closes.
  //
  // The panel is kept in state rather than a plain ref because it can reach the page a commit after this component
  // mounts: Portal.Slot renders nothing until the overlay slot it fills is in the page, so when the app layout mounts
  // in the same commit the panel comes one commit later. The effects run again when it arrives.
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const titleId = useId();
  // Kept across a panel that is replaced while Settings stays open, when focus has already moved into the old one.
  const openerRef = useRef<Element | null>(null);

  // A layout effect so that inert comes off in the same commit that closes Settings, before the page shown next
  // focuses anything of its own (`autoFocus` runs before passive effects and cannot focus inside an inert page).
  useLayoutEffect(() => {
    if (!panel) {
      return;
    }

    openerRef.current ??= document.activeElement;

    // The page behind is inert while Settings is open, as it is behind the phone's nav drawer: `aria-modal` alone
    // leaves it in the accessibility tree in Chrome on Windows, so a screen reader could still read and reach it. That
    // page is everything beside the overlay slot in the app layout: the rail, the header and the page itself. The
    // toaster and the skip link sit outside that layout and are not made inert. The toaster is there on purpose and
    // stays usable.
    const slot = panel.closest(`#${OVERLAY_SLOT}`);
    const inerted: Element[] = [];

    for (const el of Array.from(slot?.parentElement?.children ?? [])) {
      if (el !== slot && !el.hasAttribute('inert')) {
        el.setAttribute('inert', '');
        inerted.push(el);
      }
    }

    panel.focus({ preventScroll: true });

    return () => {
      // First, since an inert element cannot take focus.
      for (const el of inerted) {
        el.removeAttribute('inert');
      }

      // Closed, or the browser went back to the page Settings was opened over.
      const backTo = backgroundRef.current;
      const returning =
        returningRef.current || (backTo != null && window.location.pathname === backTo.pathname);
      const opener = openerRef.current;

      if (returning && opener instanceof HTMLElement && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [panel]);

  useEffect(() => {
    if (!panel) {
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') {
        return;
      }

      const active = document.activeElement;

      // A menu, list or dialog open inside Settings sits outside this panel and looks after its own focus. So does the
      // toaster. That holds only while focus is out there: a help popover opened by hovering its (?) leaves focus in
      // Settings, where Tab still goes round Settings.
      if (!panel.contains(active) && (document.querySelector(OPEN_LAYER) || active?.closest(TOASTER))) {
        return;
      }

      const items = tabbablesIn(panel);
      const first = items[0];
      const last = items[items.length - 1];

      if (!first || !last) {
        e.preventDefault();
        panel.focus();

        return;
      }

      if (!panel.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && (active === first || active === panel)) {
        e.preventDefault();
        last.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);

    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [panel]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // A popover, menu, dropdown or dialog open inside Settings takes this Escape and closes
      // itself; only an Escape with none of them open closes Settings. Tooltips are not in the
      // list: Radix marks an Escape handled when it closes one too, and the close button's own
      // tooltip says "Close settings (Esc)". Checked on window in the capture phase, before Radix
      // sees the key, because by the bubble phase the layer may already be gone from the page.
      if (e.key === 'Escape' && !document.querySelector(OPEN_LAYER)) {
        handleClose();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);

    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleClose]);

  if (isMobile == null) {
    return null;
  }

  if (isMobile) {
    // The query comes along: a callback's result (`?registration=`) arrives this way.
    return <Navigate to={settingsPathToProfile(location.pathname) + location.search} replace />;
  }

  return (
    <Portal.Slot id={OVERLAY_SLOT}>
      <div
        className="pointer-events-auto flex h-full bg-black/70 backdrop-blur-[2px] items-center justify-center"
        onClick={handleClose}
      >
        <div
          ref={setPanel}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className="flex w-full max-w-6xl mx-8 h-[calc(100%-4rem)] rounded-xl overflow-hidden shadow-2xl border border-border bg-background relative outline-none"
          onClick={(e) => e.stopPropagation()}
        >
          <IconButton
            variant="ghost"
            onClick={handleClose}
            label={t('SETTINGS_CLOSE')}
            tooltip={t('SETTINGS_CLOSE_HINT')}
            className="absolute top-3 right-3 z-10"
          >
            <X className="h-4 w-4" />
          </IconButton>

          <ScrollArea className="w-60 flex-shrink-0 border-r border-border">
            <aside className="flex flex-col gap-1 p-4">
              <p id={titleId} className="mb-2 px-3 text-xs font-semibold text-muted-foreground">
                Settings
              </p>

              {visibleSettingsSections().map((section) => {
                const Icon = section.icon;

                return (
                  <NavLink
                    key={section.id}
                    to={`/settings/${section.id}`}
                    state={{ backgroundLocation }}
                    className={navLinkClass}
                  >
                    <Icon className="h-4 w-4" />
                    {section.label}
                  </NavLink>
                );
              })}

              {/* GraphiQL is a full-page IDE served by the API, so it opens in a
                  new tab rather than inside the settings modal. Authenticate it
                  with a key from the API keys section above. The API serves it
                  only when `graphql.ide` is on (off in production by default),
                  so the link follows the flag rather than pointing at a 404. */}
              {isFeatureEnabled('graphql.ide') ? (
                <a
                  href={buildApiUrl('/api/graphiql')}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={navLinkClass({ isActive: false })}
                >
                  <Braces className="h-4 w-4" />
                  GraphiQL
                  <ExternalLink className="ml-auto h-3.5 w-3.5 opacity-60" />
                </a>
              ) : null}
            </aside>
          </ScrollArea>

          <ScrollArea className="flex-1">
            <main>
              {/* Left-aligned beside the nav, not centred in the pane: centred, a narrow page
                  left a wide empty strip between the nav and the cards. The wider right
                  padding keeps a section's header buttons clear of the dialog's close button
                  in a narrow window. */}
              <div className="max-w-[calc(48rem+5.5rem)] pt-7 pr-14 pb-10 pl-8">
                <SettingsSectionBody
                  section={location.pathname.split('/').pop() || 'appearance'}
                  fallbackTo="/settings/appearance"
                />
              </div>
            </main>
          </ScrollArea>
        </div>
      </div>
    </Portal.Slot>
  );
}
