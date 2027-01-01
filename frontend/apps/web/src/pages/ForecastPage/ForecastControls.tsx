import { type ReactNode, useEffect, useRef, useState } from 'react';

import { fetchJson } from '@ci/common';
import { Button, Switch } from '@ci/shadcn';

import { useSessionAuth } from '@/hooks';

const options = [
  ['training', 'Learn from my activity history'],
  ['assistant', 'Use forecasts in chat, assistant tools, API clients and task suggestions'],
  ['places', 'Show next places from location history'],
  ['metrics', 'Forecast daily metrics'],
  ['calendar', 'Compare predictions with timed calendar events'],
] as const;

type Preferences = Record<(typeof options)[number][0] | 'paused', boolean>;
type Vote = 'useful' | 'interruption' | 'neither';
interface Review {
  total: number;
  scored: number;
  model: number;
  routine: number;
  calendar: number | null;
  useful: number;
  interruptions: number;
  rated: number;
  latest: { id: string; date: string; vote: Vote | null } | null;
  lastShared: string | null;
  lastSharedWith: string | null;
}

const labels = { useful: 'Useful', interruption: 'Unwanted interruption', neither: 'Neither' };
const base = '/api/forecast/';

function Evidence({ headers, calendar }: { headers: Record<string, string>; calendar: boolean }) {
  const [report, setReport] = useState<Review>();
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetchJson<Review>(base + 'review', { headers, signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) {
          setReport(result);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setError(true);
        }
      });

    return () => controller.abort();
  }, [headers]);

  async function vote(id: string, value: Vote) {
    setSaving(true);
    setError(false);
    try {
      setReport(
        await fetchJson<Review>(base + 'review', {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, vote: value }),
        }),
      );
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="grid gap-2 border-t pt-3 text-sm">
      {error ? <p role="alert">Couldn’t update your forecast review. Close it and try again.</p> : null}
      {!report && !error ? <p role="status">Checking completed forecasts…</p> : null}
      {report ? (
        <>
          <p>
            {report.lastShared
              ? 'Forecast last supplied to ' +
                (report.lastSharedWith ?? 'an assistant') +
                ' on ' +
                new Date(report.lastShared).toLocaleString() +
                '.'
              : 'No forecast sharing recorded yet.'}
          </p>
          <h3 className="font-semibold">Work time over the last seven full days</h3>
          <p>
            Two weeks of retrospective machine labels and a supported forecast were available for{' '}
            {report.scored} of {report.total} forecast slots.
          </p>
          {report.scored > 0 ? (
            <p>
              Correct work or non-work calls out of {report.scored} — forecast {report.model}, same weekday
              and time last week {report.routine}
              {report.calendar == null ? '.' : ', calendar ' + report.calendar + '.'}
            </p>
          ) : null}
          <p className="text-muted-foreground">
            We compare WORK with all other known labels at the same weekday and 15-minute slot in UTC.
            Calendar bookings count as work only if recorded before issue. Your ratings are separate.
          </p>
          {calendar && report.calendar == null ? (
            <p>Calendar comparison unavailable. We need matching timed events with no uncertain edits.</p>
          ) : null}
          <p>
            You rated {report.rated} forecasts, including {report.useful} useful and {report.interruptions}{' '}
            unwanted interruptions.
          </p>
          {report.latest ? (
            <div
              role="group"
              aria-label="Rate the latest forecast"
              className="flex flex-wrap items-center gap-2"
            >
              <span>Forecast for {report.latest.date}</span>
              {(Object.keys(labels) as Vote[]).map((value) => (
                <Button
                  key={value}
                  size="sm"
                  variant={report.latest?.vote === value ? 'default' : 'outline'}
                  disabled={saving}
                  aria-pressed={report.latest?.vote === value}
                  onClick={() => void vote(report.latest!.id, value)}
                >
                  {labels[value]}
                </Button>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export function ForecastControls({ children }: { children: ReactNode }) {
  const { ready, authToken, headers } = useSessionAuth();
  const [session, setSession] = useState<{ headers: Record<string, string>; settings: Preferences }>();
  const settings = session?.headers === headers ? session.settings : undefined;
  const [pausing, setPausing] = useState(false);
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);
  const current = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    setSession(undefined);
    setPausing(false);
    setError(false);
    setSaving(false);
    if (!ready || !authToken) {
      return;
    }

    const request = new AbortController();
    current.current = request;
    void fetchJson<Preferences>(base + 'preferences', { headers, signal: request.signal })
      .then((result) => {
        if (!result) {
          throw new Error('Missing forecast settings');
        }

        if (!request.signal.aborted) {
          setSession({ headers, settings: result });
        }
      })
      .catch(() => {
        if (!request.signal.aborted) {
          setError(true);
        }
      });

    return () => request.abort();
  }, [ready, authToken, headers, retry]);

  async function save(key: keyof Preferences, value: boolean) {
    const request = current.current;
    if (!request || request.signal.aborted) {
      return;
    }

    setPausing(key === 'paused' && value);
    setSaving(true);
    setError(false);
    try {
      const result = await fetchJson<Preferences>(base + 'preferences', {
        method: 'POST',
        signal: request.signal,
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ [key]: value }),
      });
      if (!result) {
        throw new Error('Missing forecast settings');
      }

      if (!request.signal.aborted) {
        setSession({ headers, settings: result });
      }
    } catch {
      if (!request.signal.aborted) {
        setError(true);
      }
    } finally {
      if (!request.signal.aborted) {
        setSaving(false);
        setPausing(false);
      }
    }
  }

  if (!ready) {
    return null;
  }

  if (!authToken) {
    return (
      <>
        <p className="mb-3 text-sm text-muted-foreground">
          Manage personal forecasting in the signed-in web app.
        </p>
        {children}
      </>
    );
  }

  return (
    <>
      <section className="mb-5 grid gap-3 rounded-xl border bg-card p-4" aria-label="My forecast settings">
        {error ? (
          <p role="alert">
            Couldn’t confirm your settings.{' '}
            <Button variant="outline" size="sm" onClick={() => setRetry((n) => n + 1)}>
              Check again
            </Button>
          </p>
        ) : null}
        {!settings && !error ? <p role="status">Checking your forecast settings…</p> : null}
        {settings ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">
                {settings.paused ? 'Forecasts paused for you' : 'Your forecasts'}
              </h2>
              <Button
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() => void save('paused', !settings.paused)}
              >
                {settings.paused ? 'Resume forecasts' : 'Pause forecasts'}
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">
              Learning and assistant use now need your permission, even on an existing account. Pausing keeps
              saved forecasts and model checkpoints. It doesn’t pause anyone else.
            </p>
            <details onToggle={(event) => setOpened(event.currentTarget.open)}>
              <summary className="cursor-pointer text-sm font-medium">Sources, sharing and results</summary>
              <div className="mt-3 grid gap-3">
                {options.map(([key, label]) => (
                  <label className="flex items-center justify-between gap-4 text-sm" key={key}>
                    {label}
                    <Switch
                      aria-label={label}
                      checked={settings[key]}
                      disabled={settings.paused || saving}
                      onCheckedChange={(value) => void save(key, value)}
                    />
                  </label>
                ))}
                {opened && !settings.paused && !pausing && !error ? (
                  <Evidence key={String(settings.calendar)} headers={headers} calendar={settings.calendar} />
                ) : null}
              </div>
            </details>
          </>
        ) : null}
      </section>
      {settings && !settings.paused && !pausing && !error ? children : null}
    </>
  );
}
