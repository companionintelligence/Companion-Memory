import type { ReactNode } from 'react';

import { formatModelBytes, openLinkOutsideApp, type DesktopUpdateStatus } from '@ci/common';
import { Button, Switch } from '@ci/shadcn';
import { CircleArrowUp, Download, RefreshCw } from '@ci/shadcn/icons';
import { Trans, useTranslation } from 'react-i18next';

import { DesktopUpdateProgressCard } from '@/components/DesktopUpdate/DesktopUpdateCards';
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';
import { useDesktopUpdate } from '@/hooks/useDesktopUpdate';

import {
  SettingsGroup,
  SettingsHint,
  SettingsLoading,
  SettingsNotice,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
} from '../kit';

/** Where every Memory Desktop release can be downloaded, for a Memory Desktop that can't say. */
const RELEASES_PAGE = 'https://github.com/companionintelligence/Companion-Memory/releases';

/** A link that opens in the browser, not in the app's window. */
function OutsideLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="font-medium underline underline-offset-2"
      onClick={(event) => {
        event.preventDefault();
        void openLinkOutsideApp(href).catch(() => {});
      }}
    >
      {children}
    </a>
  );
}

function useLastChecked(lastChecked: string | null): string {
  const { t } = useTranslation();
  const fmt = useDateTimeFormat();

  if (!lastChecked) {
    return t('DESKTOP_UPDATE_NOT_CHECKED');
  }

  const time = fmt.time(lastChecked, { hour: '2-digit', minute: '2-digit' });
  const date = fmt.date(lastChecked, { day: 'numeric', month: 'long' });

  return date === fmt.date(new Date(), { day: 'numeric', month: 'long' })
    ? t('DESKTOP_UPDATE_LAST_CHECKED_TODAY', { time })
    : t('DESKTOP_UPDATE_LAST_CHECKED', { date, time });
}

function ReadyCard({ status, onUpdate }: { status: DesktopUpdateStatus; onUpdate: () => void }) {
  const { t } = useTranslation();
  const update = status.update;

  if (!update) {
    return null;
  }

  if (!update.canInstall) {
    return (
      <div className="space-y-2">
        <SettingsNotice
          tone="info"
          icon={CircleArrowUp}
          title={t('DESKTOP_UPDATE_READY_TITLE', { version: update.version })}
        >
          {t('DESKTOP_UPDATE_MANUAL_ONLY')}{' '}
          <OutsideLink href={update.releasePage}>
            {t('DESKTOP_UPDATE_DOWNLOAD', { version: update.version })}
          </OutsideLink>
        </SettingsNotice>
        <SettingsHint>{t('DESKTOP_UPDATE_NO_BACKUP')}</SettingsHint>
      </div>
    );
  }

  // serverSize is what is still to download, so 0 means every Memory part is here already.
  const sizes =
    update.appSize != null && update.serverSize === 0
      ? t('DESKTOP_UPDATE_READY_APP_ONLY', { appSize: formatModelBytes(update.appSize) })
      : update.appSize != null && update.serverSize != null
        ? t('DESKTOP_UPDATE_READY_SIZES', {
            appSize: formatModelBytes(update.appSize),
            serverSize: formatModelBytes(update.serverSize),
          })
        : t('DESKTOP_UPDATE_READY_NO_SIZES');

  return (
    <div className="space-y-2">
      <SettingsNotice
        tone="success"
        icon={CircleArrowUp}
        title={
          <span className="text-base text-foreground">
            {t('DESKTOP_UPDATE_READY_TITLE', { version: update.version })}
          </span>
        }
        action={
          <Button type="button" onClick={onUpdate}>
            <Download className="h-4 w-4" />
            {t('DESKTOP_UPDATE_UPDATE_AND_RESTART')}
          </Button>
        }
      >
        <span className="text-foreground/80">
          {sizes} <OutsideLink href={update.releasePage}>{t('DESKTOP_UPDATE_WHATS_NEW')}</OutsideLink>
        </span>
      </SettingsNotice>
      <SettingsHint>{t('DESKTOP_UPDATE_NO_BACKUP')}</SettingsHint>
      {update.asksForPassword ? <SettingsHint>{t('DESKTOP_UPDATE_PASSWORD_HINT')}</SettingsHint> : null}
    </div>
  );
}

/**
 * Settings > App updates, in Memory Desktop only (settingsNav.ts `desktopOnly`): this version and when Memory Desktop
 * last asked for a new one, "Check now", a ready update with "Update and restart", the progress while it gets ready,
 * what went wrong when it failed (with the download to install by hand), and "Tell me when an update is ready".
 *
 * Memory Desktop does the work (`frontend/apps/desktop/src-tauri/src/app_update.rs`). It downloads the new version's
 * Memory parts first, while this version keeps running, then the app, installs it and restarts once.
 */
export function AppUpdatesSection() {
  const { t } = useTranslation();
  const { status, loaded, running, check, start, setReminders, actionError } = useDesktopUpdate();
  const lastChecked = useLastChecked(status?.lastChecked ?? null);
  const title = t('DESKTOP_UPDATE_SETTINGS_TITLE');
  const description = t('DESKTOP_UPDATE_SETTINGS_DESCRIPTION');

  if (!loaded) {
    return (
      <SettingsSection title={title} description={description}>
        <SettingsGroup>
          <SettingsLoading />
        </SettingsGroup>
      </SettingsSection>
    );
  }

  if (!status) {
    return (
      <SettingsSection title={title} description={description}>
        <SettingsNotice tone="info">
          {t('DESKTOP_UPDATE_UNAVAILABLE')}{' '}
          <OutsideLink href={RELEASES_PAGE}>{t('DESKTOP_UPDATE_ALL_RELEASES')}</OutsideLink>
        </SettingsNotice>
      </SettingsSection>
    );
  }

  const progress = status.progress;
  const failed = progress?.error != null ? progress : null;
  // A failure at the restart comes after the install: the new version is on disk, so trying again would only
  // reinstall it. Opening the app again is what's left, and the error says so.
  const installedNotRestarted = failed?.phase === 'restart';
  const failedPage = status.update?.releasePage ?? status.releasesPage;
  const upToDate = !status.update && !running && status.lastChecked != null && !status.checkError;

  return (
    <SettingsSection title={title} description={description}>
      <SettingsGroup testId="app-updates">
        <SettingsRow
          align="start"
          control={
            <Button
              type="button"
              variant="outline"
              onClick={() => void check()}
              disabled={status.checking || running}
            >
              <RefreshCw className={status.checking ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
              {status.checking ? t('DESKTOP_UPDATE_CHECKING') : t('DESKTOP_UPDATE_CHECK_NOW')}
            </Button>
          }
          label={
            <span className="font-normal text-muted-foreground">
              <Trans
                i18nKey="DESKTOP_UPDATE_CURRENT"
                values={{ version: status.currentVersion }}
                components={{ bold: <strong className="font-semibold text-foreground" /> }}
              />{' '}
              {lastChecked}
            </span>
          }
        >
          <div className="space-y-3">
            {status.checkError ? (
              <SettingsStatus tone="error">
                {t('DESKTOP_UPDATE_CHECK_FAILED', { error: status.checkError })}
                {/* A failed check offers no update, so this is the way to a release left on the page. A failed
                    update's card below has its own link. */}
                {failed ? null : (
                  <>
                    {' '}
                    <OutsideLink href={status.releasesPage}>
                      {t('DESKTOP_UPDATE_DOWNLOAD_BY_HAND')}
                    </OutsideLink>
                  </>
                )}
              </SettingsStatus>
            ) : null}
            {running && progress ? (
              <DesktopUpdateProgressCard
                progress={progress}
                asksForPassword={status.update?.asksForPassword}
                className="shadow-none"
              />
            ) : null}
            {failed ? (
              <SettingsNotice
                tone="error"
                title={t(
                  installedNotRestarted
                    ? 'DESKTOP_UPDATE_NOT_RESTARTED_TITLE'
                    : 'DESKTOP_UPDATE_FAILED_TITLE',
                )}
                action={
                  status.update?.canInstall && !installedNotRestarted ? (
                    <Button type="button" variant="outline" onClick={() => void start()}>
                      {t('DESKTOP_UPDATE_TRY_AGAIN')}
                    </Button>
                  ) : null
                }
              >
                <span className="block">{failed.error}</span>
                <OutsideLink href={failedPage}>{t('DESKTOP_UPDATE_DOWNLOAD_BY_HAND')}</OutsideLink>
              </SettingsNotice>
            ) : null}
            {!running && !failed ? <ReadyCard status={status} onUpdate={() => void start()} /> : null}
            {upToDate ? (
              <SettingsStatus tone="success">{t('DESKTOP_UPDATE_UP_TO_DATE')}</SettingsStatus>
            ) : null}
            {actionError ? <SettingsStatus tone="error">{actionError}</SettingsStatus> : null}
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup>
        <SettingsRow
          label={t('DESKTOP_UPDATE_REMIND_LABEL')}
          htmlFor="desktop-update-reminders"
          hint={t('DESKTOP_UPDATE_REMIND_HINT')}
          control={
            <Switch
              id="desktop-update-reminders"
              aria-label={t('DESKTOP_UPDATE_REMIND_LABEL')}
              checked={status.reminders}
              onCheckedChange={(checked) => void setReminders(checked)}
            />
          }
        />
      </SettingsGroup>
    </SettingsSection>
  );
}
