import { formatModelBytes, type DesktopUpdatePhase, type DesktopUpdateProgress } from '@ci/common';
import { Button, cn, Progress } from '@ci/shadcn';
import { CircleArrowUp, Download } from '@ci/shadcn/icons';
import { Trans, useTranslation } from 'react-i18next';

const ACCENT_ICON = 'text-teal-700 dark:text-teal-300';

/** The card look the update reminder and the progress share: the app's popover surface, as its toasts have. */
const CARD =
  'flex w-full items-start gap-3 rounded-xl border bg-popover px-4 py-3 text-sm text-popover-foreground shadow-lg';

type Translate = ReturnType<typeof useTranslation>['t'];

function phaseLabel(t: Translate, phase: DesktopUpdatePhase, asksForPassword: boolean): string {
  switch (phase) {
    case 'preparing':
      return t('DESKTOP_UPDATE_PHASE_PREPARING');
    case 'images':
      return t('DESKTOP_UPDATE_PHASE_IMAGES');
    case 'download':
      return t('DESKTOP_UPDATE_PHASE_DOWNLOAD');
    case 'verify':
      return t('DESKTOP_UPDATE_PHASE_VERIFY');
    case 'install':
      return asksForPassword ? t('DESKTOP_UPDATE_PHASE_INSTALL_PASSWORD') : t('DESKTOP_UPDATE_PHASE_INSTALL');
    case 'restart':
      return t('DESKTOP_UPDATE_PHASE_RESTART');
  }
}

/** How far it has got, 0 to 100, or null when the total isn't known. */
export function progressPercent(
  progress: Pick<DesktopUpdateProgress, 'doneBytes' | 'totalBytes'>,
): number | null {
  if (!progress.totalBytes || progress.totalBytes <= 0) {
    return null;
  }

  return Math.min(100, Math.round((progress.doneBytes / progress.totalBytes) * 100));
}

/**
 * "Getting 2026.11.26 ready": a running update, with the bytes downloaded so far (the new Memory parts and the app
 * together). Settings > App updates shows it in place of the ready card, and the reminder shows it as a toast.
 */
export function DesktopUpdateProgressCard({
  progress,
  asksForPassword = false,
  className,
}: {
  progress: DesktopUpdateProgress;
  asksForPassword?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const title = progress.version
    ? t('DESKTOP_UPDATE_PROGRESS_TITLE', { version: progress.version })
    : t('DESKTOP_UPDATE_PROGRESS_TITLE_NO_VERSION');
  const percent = progressPercent(progress);

  return (
    <div data-testid="desktop-update-progress" className={cn(CARD, className)}>
      <Download className={cn('mt-0.5 size-4 shrink-0', ACCENT_ICON)} aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-2.5">
        <div>
          <p className="font-medium">{title}</p>
          <p className="leading-relaxed text-muted-foreground">{t('DESKTOP_UPDATE_PROGRESS_BODY')}</p>
        </div>
        {percent != null ? <Progress value={percent} aria-label={title} /> : null}
        <p className="text-xs text-muted-foreground" role="status">
          {phaseLabel(t, progress.phase, asksForPassword)}
          {percent != null && progress.totalBytes ? (
            <>
              {' · '}
              <Trans
                i18nKey="DESKTOP_UPDATE_PROGRESS_BYTES"
                values={{
                  done: formatModelBytes(progress.doneBytes),
                  total: formatModelBytes(progress.totalBytes),
                }}
                components={{ bold: <strong className="font-semibold text-foreground" /> }}
              />
            </>
          ) : null}
        </p>
      </div>
    </div>
  );
}

/** "Memory Desktop 2026.11.26 is ready", with Later and Update now: the reminder when the app opens. */
export function DesktopUpdateReminderCard({
  version,
  onLater,
  onUpdate,
}: {
  version: string;
  onLater: () => void;
  onUpdate: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div data-testid="desktop-update-reminder" className={CARD}>
      <CircleArrowUp className={cn('mt-0.5 size-4 shrink-0', ACCENT_ICON)} aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-3">
        <div>
          <p className="font-medium">{t('DESKTOP_UPDATE_REMINDER_TITLE', { version })}</p>
          <p className="leading-relaxed text-muted-foreground">{t('DESKTOP_UPDATE_REMINDER_BODY')}</p>
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onLater}>
            {t('DESKTOP_UPDATE_LATER')}
          </Button>
          <Button type="button" size="sm" onClick={onUpdate}>
            {t('DESKTOP_UPDATE_UPDATE_NOW')}
          </Button>
        </div>
      </div>
    </div>
  );
}
