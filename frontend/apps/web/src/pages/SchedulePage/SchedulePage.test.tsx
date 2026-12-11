import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RhythmDay, ScheduleEvent } from '@/api/useScheduleService';
import { renderWithProviders } from '@/test/renderWithProviders';

import { SchedulePage } from './SchedulePage';

const toastError = vi.hoisted(() => vi.fn());
const toastDismiss = vi.hoisted(() => vi.fn());

const h = vi.hoisted(() => ({
  schedule: {} as Record<string, unknown>,
  plan: {} as Record<string, unknown>,
  forecast: [
    {
      data: { systemStatus: 'READY', buckets: [] as unknown[] } as {
        systemStatus: string;
        generatedAt?: string;
        buckets: unknown[];
      } | null,
      loading: false,
      stalled: false,
    },
    { refetch: vi.fn() },
  ] as [
    {
      data: { systemStatus: string; generatedAt?: string; buckets: unknown[] } | null;
      loading: boolean;
      stalled: boolean;
    },
    { refetch: ReturnType<typeof vi.fn> },
  ],
  reschedule: vi.fn(),
  hbpeEnabled: true,
  /** The profile zone `useCurrentUser` reports; null exercises the browser fallback. */
  profileTimeZone: null as string | null,
}));

vi.mock('@/api/useScheduleService', () => ({
  useScheduleService: () => h.schedule,
}));

vi.mock('@/api/useForecastService', () => ({
  useForecastService: () => h.forecast,
}));

// Defaults ON so the existing rhythm-copy tests exercise the resolved-data
// branches; the off-vs-failed distinction below flips this explicitly.
vi.mock('@/common/feature', () => ({
  useFeatures: () => ({
    isFeatureEnabled: (flag: string) => {
      if (flag === 'hbpe') {
        return h.hbpeEnabled;
      }

      return true;
    },
  }),
}));

vi.mock('@/pages/PlanPage/usePlanTasks', () => ({
  usePlanTasks: () => h.plan,
}));

vi.mock('@/api/useRescheduleEvent', () => ({
  useRescheduleEvent: () => h.reschedule,
}));

// The page reads the owner's zone to draw in. `useCurrentUser` reaches for the
// auth hook context, which `renderWithProviders` deliberately does not supply.
// Sonner only paints behind a mounted Toaster, which this page does not own.
vi.mock('@ci/shadcn', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return {
    ...actual,
    useToast: () => ({ toast: { error: toastError, dismiss: toastDismiss } }),
  };
});

vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    user: { id: 'u1', timezone: h.profileTimeZone },
    loading: false,
    error: undefined,
    refetch: vi.fn(),
  }),
}));

/**
 * Stand-in for the grid.
 *
 * The page's job here is wiring — which footer copy it chooses, what colour
 * mode it hands down, and what it does with a rejected move — and driving those
 * through real HTML5 drag events would test VerticalCalendar instead. The stub
 * exposes the callbacks as buttons and renders the footer verbatim.
 */
vi.mock('@/components/HorizonGrid', () => ({
  VerticalCalendar: ({
    footer,
    colorMode,
    occupancy,
    timeZone,
    onMoveEvent,
    onSelectSlot,
    onSelectDay,
    liftSelectedHour,
  }: {
    footer?: string;
    colorMode?: string;
    occupancy?: unknown[];
    timeZone?: string;
    onMoveEvent: (id: string, at: Date) => void;
    onSelectSlot?: (slot: { instant: Date; allDay: boolean }) => void;
    onSelectDay?: (day: Date) => void;
    liftSelectedHour?: boolean;
  }) => (
    <div data-testid="vertical-calendar">
      <button type="button" onClick={() => onSelectDay?.(new Date(2026, 7, 6))}>
        stub-select-day
      </button>
      <button
        type="button"
        onClick={() => onSelectSlot?.({ instant: new Date(2026, 7, 6, 16, 15), allDay: false })}
      >
        stub-slot
      </button>
      <button type="button" onClick={() => onMoveEvent('e1', new Date())}>
        stub-move
      </button>
      {/* A second chip, so a test can drag the planner's block specifically. */}
      <button type="button" onClick={() => onMoveEvent('pb1', MOVED_TO)}>
        stub-move-planned
      </button>
      <p data-testid="stub-color-mode">{colorMode}</p>
      <p data-testid="stub-occupancy">{occupancy?.length ?? 0}</p>
      <p data-testid="stub-time-zone">{timeZone}</p>
      <p data-testid="stub-lift-selected">{String(Boolean(liftSelectedHour))}</p>
      <p>{footer}</p>
    </div>
  ),
}));

/** Where `stub-move-planned` drops its chip. */
const MOVED_TO = new Date('2026-08-07T18:30:00Z');

vi.mock('@/components/TaskSlate', () => {
  type DrawerProps = {
    open: boolean;
    sections: { key: string; tasks: { id: string; title: string }[] }[];
    onDismissProposed: (id: string) => void;
    onPlace?: (id: string) => void;
    insight?: string | null;
    error?: boolean;
  };

  return {
    TaskSlateDrawer: ({ open, sections, onDismissProposed, onPlace, insight, error }: DrawerProps) =>
      open ? (
        <div data-testid="slate-drawer">
          <p>{insight ?? 'No predictions available'}</p>
          {error && <p>Could not load your plan. Try again shortly.</p>}
          {sections.flatMap((section) =>
            section.tasks.map((task) => (
              <div key={task.id}>
                <button type="button" onClick={() => onPlace?.(task.id)}>
                  Add {task.title} at this time
                </button>
                <button
                  type="button"
                  aria-label={`Dismiss ${task.title}`}
                  onClick={() => onDismissProposed(task.id)}
                />
              </div>
            )),
          )}
        </div>
      ) : null,
  };
});

const event = (overrides: Partial<ScheduleEvent> = {}): ScheduleEvent => ({
  id: 'e1',
  title: 'Standup',
  description: null,
  startTime: new Date(2026, 7, 3, 9).toISOString(),
  endTime: new Date(2026, 7, 3, 9, 30).toISOString(),
  isAllDay: false,
  status: 'confirmed',
  category: null,
  locationName: null,
  sourceSystem: null,
  externalSyncStatus: null,
  ...overrides,
});

/** A planner-minted chip: the calendar row plus the task standing behind it. */
const plannedBlock = (overrides: Partial<ScheduleEvent> = {}): ScheduleEvent =>
  event({
    id: 'pb1',
    title: 'Call the dentist',
    eventType: 'planned_block',
    taskId: 't1',
    ...overrides,
  });

const drawnCluster = {
  clusterId: 'c1',
  name: 'Morning gym',
  l0Class: 'EXERCISE',
  pOccur: 0.9,
  scheduled: false,
  daypartProbs: [
    { label: 'night', probability: 0.9 },
    { label: 'morning', probability: 0.9 },
    { label: 'afternoon', probability: 0.9 },
    { label: 'evening', probability: 0.9 },
  ],
};

/**
 * A forecast day the grid would actually draw.
 *
 * The footer's success copy is gated on the window carrying a pattern above
 * RHYTHM_NOISE_FLOOR, so a day of empty clusters is the "learned nothing yet"
 * case, not the happy path — anything asserting the happy path has to seed a
 * cluster heavy enough to light a cell.
 */
const rhythmDay = (date: string, clusters: RhythmDay['clusters'] = [drawnCluster]): RhythmDay => ({
  date,
  dow: 'Wed',
  clusters,
});

function setSchedule(over: Record<string, unknown> = {}) {
  h.schedule = {
    events: [event()],
    rhythm: [],
    generatedAt: null,
    rhythmCoversWindow: false,
    loading: false,
    fetching: false,
    error: false,
    refetch: vi.fn(),
    ...over,
  };
}

function setPlan(over: Record<string, unknown> = {}) {
  h.plan = {
    backlog: [],
    backlogCount: 0,
    loading: false,
    error: false,
    placeOnDay: vi.fn().mockResolvedValue(undefined),
    dismissProposed: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
}

beforeEach(() => {
  setSchedule();
  setPlan();
  h.forecast = [
    { data: { systemStatus: 'READY', buckets: [] }, loading: false, stalled: false },
    { refetch: vi.fn() },
  ];
  h.reschedule = vi.fn().mockResolvedValue(undefined);
  h.hbpeEnabled = true;
  h.profileTimeZone = null;
});

afterEach(() => vi.clearAllMocks());

describe('SchedulePage — occupancy belongs on the day strip', () => {
  function todayBucket() {
    const at = new Date();
    at.setHours(9, 0, 0, 0);

    return {
      bucketIndex: 36,
      startTime: at.toISOString(),
      l0Probs: [{ label: 'WORK', probability: 0.8 }],
      l1Probs: [],
      l2Probs: null,
      q10: 0.5,
      q50: 0.8,
      q90: 0.9,
    };
  }

  it('hands the 96-bin histogram to the calendar instead of a band above it', () => {
    h.forecast = [
      { data: { systemStatus: 'READY', buckets: [todayBucket()] }, loading: false, stalled: false },
      { refetch: vi.fn() },
    ];

    renderWithProviders(<SchedulePage />);

    expect(screen.queryByTestId('prediction-band')).not.toBeInTheDocument();
    expect(screen.queryByText(/Tomorrow's prediction band/)).not.toBeInTheDocument();
    expect(screen.getByTestId('stub-occupancy')).toHaveTextContent('1');
  });

  it('withholds occupancy when the HBPE flag is off', () => {
    h.hbpeEnabled = false;
    h.forecast = [
      { data: { systemStatus: 'READY', buckets: [todayBucket()] }, loading: false, stalled: false },
      { refetch: vi.fn() },
    ];

    renderWithProviders(<SchedulePage />);

    expect(screen.getByTestId('stub-occupancy')).toHaveTextContent('0');
  });
});

describe('SchedulePage — what the footer is allowed to claim', () => {
  it('says the rhythm is live only when it covers the window on screen', () => {
    setSchedule({
      generatedAt: '2026-08-05T03:00:00.000Z',
      rhythm: [rhythmDay('2026-08-05')],
      rhythmCoversWindow: true,
    });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText(/Pattern rhythm \(HBPE\) from your history, updated/)).toBeInTheDocument();
  });

  it('does not claim a live layer over a week the grid draws no rhythm for', () => {
    // `week_forecast` answers with a row per day whether or not any recurrence
    // profile qualified, so a cold or thin model resolves for the right window
    // carrying nothing to draw. The footer used to read "from your history,
    // updated <date>" over seven blank strips.
    setSchedule({
      generatedAt: '2026-08-05T03:00:00.000Z',
      rhythm: [rhythmDay('2026-08-05', [])],
      rhythmCoversWindow: true,
    });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText(/No rhythm pattern learned for this week yet/)).toBeInTheDocument();
    expect(screen.queryByText(/Pattern rhythm \(HBPE\) from your history/)).not.toBeInTheDocument();
  });

  it('treats clusters too faint for the grid to light as no rhythm at all', () => {
    // A day whose every daypart weight lands under RHYTHM_NOISE_FLOOR renders
    // exactly like a day of no clusters, so counting `clusters.length` alone
    // let the footer claim a layer nothing on screen shows.
    setSchedule({
      generatedAt: '2026-08-05T03:00:00.000Z',
      rhythm: [rhythmDay('2026-08-05', [{ ...drawnCluster, pOccur: 0.04 }])],
      rhythmCoversWindow: true,
    });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText(/No rhythm pattern learned for this week yet/)).toBeInTheDocument();
  });

  it('does not claim freshness for a week the forecast horizon cannot reach', () => {
    // The regression: the forecast resolved (so `generatedAt` was set) but for
    // the wrong seven days, and the footer went on saying "updated <date>" over
    // an empty lane — which reads as "the model knows nothing about you".
    setSchedule({ generatedAt: '2026-08-05T03:00:00.000Z', rhythm: [], rhythmCoversWindow: false });

    renderWithProviders(<SchedulePage />);

    expect(screen.queryByText(/Pattern rhythm \(HBPE\)/)).not.toBeInTheDocument();
    expect(screen.getByText(/only covers the next seven days/)).toBeInTheDocument();
  });

  it('tells the user to wait when Predict is running and the strip is empty', () => {
    h.forecast = [
      { data: { systemStatus: 'NIGHTLY:label', buckets: [] }, loading: false, stalled: false },
      { refetch: vi.fn() },
    ];
    setSchedule({
      generatedAt: '2026-08-28T21:00:00.000Z',
      rhythm: [{ date: '2026-08-28', dow: 'Fri', clusters: [] }],
      rhythmCoversWindow: true,
    });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText(/the day colours will fill in/)).toBeInTheDocument();
    expect(screen.queryByText(/Pattern rhythm \(HBPE\) from your history/)).not.toBeInTheDocument();
  });

  it('says the layer is off when the hbpe flag is off', () => {
    h.hbpeEnabled = false;
    setSchedule({ generatedAt: null, rhythm: [], rhythmCoversWindow: false });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText(/HBPE rhythm forecast is off/)).toBeInTheDocument();
  });

  it('treats in-window occupancy as a live layer when week clusters are empty', () => {
    const at = new Date();
    at.setHours(9, 0, 0, 0);
    h.forecast = [
      {
        data: {
          systemStatus: 'READY',
          generatedAt: '2026-09-06T03:00:00.000Z',
          buckets: [
            {
              bucketIndex: 36,
              startTime: at.toISOString(),
              l0Probs: [{ label: 'WORK', probability: 0.8 }],
              l1Probs: [],
              l2Probs: null,
              q10: 0.5,
              q50: 0.8,
              q90: 0.9,
            },
          ],
        },
        loading: false,
        stalled: false,
      },
      { refetch: vi.fn() },
    ];
    setSchedule({ generatedAt: null, rhythm: [], rhythmCoversWindow: false });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText(/Pattern rhythm \(HBPE\) from your history, updated/)).toBeInTheDocument();
  });

  it('says the call failed — not "off" — when the flag is on but the resolver returned nothing', () => {
    // The regression this guards: before the fix, a null `generatedAt` alone
    // decided the "off" copy, so a live flag with a swallowed HBPE failure
    // (ForecastResolver.ts's try/catch) rendered identically to the flag
    // actually being off.
    h.hbpeEnabled = true;
    setSchedule({ generatedAt: null, rhythm: [], rhythmCoversWindow: false });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText(/Couldn't reach the rhythm forecast/)).toBeInTheDocument();
    expect(screen.queryByText(/HBPE rhythm forecast is off/)).not.toBeInTheDocument();
  });

  /**
   * `generatedAt` is null while the schedule read is still on its way, not only
   * after it failed. Every load flashed the failure line, and a slow forecast
   * showed it for the whole wait, seconds before anything had failed.
   */
  it('says the forecast is loading, not unreachable, until the schedule read answers', () => {
    setSchedule({ generatedAt: null, rhythm: [], loading: true, fetching: true });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText('Loading the rhythm forecast…')).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't reach the rhythm forecast/)).not.toBeInTheDocument();
  });

  it('waits for the occupancy forecast too, since it can date the layer on its own', () => {
    h.forecast = [{ data: null, loading: true, stalled: false }, { refetch: vi.fn() }];
    setSchedule({ generatedAt: null, rhythm: [] });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText('Loading the rhythm forecast…')).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't reach the rhythm forecast/)).not.toBeInTheDocument();
  });

  it('keeps saying the forecast failed while a poll re-reads a week it failed for', () => {
    // A poll keeps the last answer on screen (`fetching` stays false), so the
    // footer must not blink to "loading" every 30 seconds.
    setSchedule({ generatedAt: null, rhythm: [], loading: true, fetching: false });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText(/Couldn't reach the rhythm forecast/)).toBeInTheDocument();
    expect(screen.queryByText('Loading the rhythm forecast…')).not.toBeInTheDocument();
  });
});

/** Open the slot drawer and click the one possibility on the rail. */
function placeFromDrawer(title: string) {
  fireEvent.click(screen.getByText('stub-slot'));
  fireEvent.click(screen.getByRole('button', { name: `Add ${title} at this time` }));
}

describe('SchedulePage — mutations that the server refuses', () => {
  it('tells the user when a placement is rejected', async () => {
    setPlan({
      backlog: [{ key: 'unscheduled', tasks: [{ id: 't1', title: 'Call the dentist' }] }],
      backlogCount: 1,
      placeOnDay: vi.fn().mockRejectedValue(new Error('slot taken')),
    });

    renderWithProviders(<SchedulePage />);
    placeFromDrawer('Call the dentist');

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/Could not put that on the calendar/)),
    );
    expect(screen.queryByText(/Could not put that on the calendar/)).not.toBeInTheDocument();
  });

  it('tells the user when a move is rejected', async () => {
    h.reschedule = vi.fn().mockRejectedValue(new Error('read only calendar'));

    renderWithProviders(<SchedulePage />);
    fireEvent.click(screen.getByText('stub-move'));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/Could not move that/)),
    );
    expect(screen.queryByText(/Could not move that/)).not.toBeInTheDocument();
  });

  it('tells the user when dismissing a proposed task is rejected', async () => {
    setPlan({
      backlog: [{ key: 'proposed', tasks: [{ id: 't1', title: 'Book the dentist' }] }],
      backlogCount: 1,
      dismissProposed: vi.fn().mockRejectedValue(new Error('gone')),
    });

    renderWithProviders(<SchedulePage />);
    fireEvent.click(screen.getByText('stub-slot'));
    fireEvent.click(screen.getByLabelText('Dismiss Book the dentist'));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/Could not dismiss that task/)),
    );
    expect(screen.queryByText(/Could not dismiss that task/)).not.toBeInTheDocument();
  });

  it('clears the message when the next attempt succeeds', async () => {
    setPlan({
      backlog: [{ key: 'unscheduled', tasks: [{ id: 't1', title: 'Call the dentist' }] }],
      backlogCount: 1,
      placeOnDay: vi.fn().mockRejectedValue(new Error('slot taken')),
    });

    renderWithProviders(<SchedulePage />);
    placeFromDrawer('Call the dentist');
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/Could not put that on the calendar/)),
    );
    expect(toastDismiss).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('stub-move'));

    await waitFor(() => expect(toastDismiss).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/Could not put that on the calendar/)).not.toBeInTheDocument();
  });
});

describe('SchedulePage — failed queries', () => {
  it('keeps the events that resolved when one field errored', () => {
    setSchedule({ error: true, events: [event({ title: 'Standup' })] });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText(/what is shown may be incomplete/)).toBeInTheDocument();
    // The grid is still on screen rather than replaced wholesale.
    expect(screen.getByTestId('vertical-calendar')).toBeInTheDocument();
  });

  it('falls back to the hard error when nothing resolved', () => {
    setSchedule({ error: true, events: [] });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText(/Could not load the schedule/)).toBeInTheDocument();
    expect(screen.queryByTestId('vertical-calendar')).not.toBeInTheDocument();
  });

  it('shows the slate as failed rather than empty when the plan list errors', () => {
    // Flag off, so an unreachable forecast can't be what keeps the week up.
    h.hbpeEnabled = false;
    setSchedule({ events: [], rhythm: [] });
    setPlan({ error: true });

    renderWithProviders(<SchedulePage />);

    expect(screen.queryByText(/Connect a calendar/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('stub-slot'));

    expect(screen.getByText(/Could not load your plan/)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing in Proposed or Unscheduled/)).not.toBeInTheDocument();
  });

  it('still shows the empty state when everything resolved and there is nothing', () => {
    // With the flag on, a null forecast is a failed call (next case); with it
    // off there is no rhythm layer to wait for, so this is a truly empty week.
    h.hbpeEnabled = false;
    setSchedule({ events: [], rhythm: [] });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByText(/Connect a calendar/)).toBeInTheDocument();
  });

  it('shows the week and says the forecast is unreachable, not "connect a calendar", when HBPE is down', () => {
    // The forecast resolver swallows an HBPE failure and answers null. An empty
    // week then got the first-run welcome, which told someone whose calendar was
    // already imported to connect one. The footer naming the real problem never
    // rendered.
    h.hbpeEnabled = true;
    setSchedule({ events: [], rhythm: [], generatedAt: null });

    renderWithProviders(<SchedulePage />);

    expect(screen.queryByText(/Connect a calendar/)).not.toBeInTheDocument();
    expect(screen.getByTestId('vertical-calendar')).toBeInTheDocument();
    expect(screen.getByText(/Couldn't reach the rhythm forecast/)).toBeInTheDocument();
  });

  it('keeps the week up when the week forecast failed but in-window occupancy answered', () => {
    const at = new Date();
    at.setHours(9, 0, 0, 0);
    h.forecast = [
      {
        data: {
          systemStatus: 'READY',
          generatedAt: '2026-09-06T03:00:00.000Z',
          buckets: [
            {
              bucketIndex: 36,
              startTime: at.toISOString(),
              l0Probs: [{ label: 'WORK', probability: 0.8 }],
              l1Probs: [],
              l2Probs: null,
              q10: 0.5,
              q50: 0.8,
              q90: 0.9,
            },
          ],
        },
        loading: false,
        stalled: false,
      },
      { refetch: vi.fn() },
    ];
    setSchedule({ events: [], rhythm: [], generatedAt: null });

    renderWithProviders(<SchedulePage />);

    expect(screen.queryByText(/Connect a calendar/)).not.toBeInTheDocument();
    expect(screen.getByTestId('vertical-calendar')).toBeInTheDocument();
    expect(screen.getByText(/Pattern rhythm \(HBPE\) from your history, updated/)).toBeInTheDocument();
  });

  it('keeps the week visible when the calendar is empty but Plan has backlog', () => {
    // Flag off, so an unreachable forecast can't be what keeps the week up.
    h.hbpeEnabled = false;
    setSchedule({ events: [], rhythm: [] });
    setPlan({
      backlog: [{ key: 'unscheduled', tasks: [{ id: 't1', title: 'Call the dentist' }] }],
      backlogCount: 1,
    });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByTestId('vertical-calendar')).toBeInTheDocument();
    expect(screen.queryByText(/Connect a calendar/)).not.toBeInTheDocument();
  });
});

describe('SchedulePage — week paging', () => {
  it('shows the date range between the arrows and updates it when paging', () => {
    setSchedule({ events: [], rhythm: [] });

    renderWithProviders(<SchedulePage />);

    const heading = () => screen.getByRole('heading', { level: 2 });
    const initial = heading().textContent;

    fireEvent.click(screen.getByLabelText('Next week'));
    expect(heading().textContent).not.toBe(initial);
    expect(screen.queryByText('Today')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back to today' }));
    expect(heading().textContent).toBe(initial);
  });

  it('keeps the grid visible on a later week even when that week is empty', () => {
    setSchedule({ events: [], rhythm: [] });

    renderWithProviders(<SchedulePage />);
    fireEvent.click(screen.getByLabelText('Next week'));

    expect(screen.getByTestId('vertical-calendar')).toBeInTheDocument();
    expect(screen.queryByText(/Connect a calendar/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Nothing on the calendar this week/)).not.toBeInTheDocument();
  });

  it('sits the week chrome above the calendar grid', () => {
    renderWithProviders(<SchedulePage />);

    const heading = screen.getByRole('heading', { level: 2 });
    const grid = screen.getByTestId('vertical-calendar');

    expect(heading.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  describe('phone layout', () => {
    function setViewport(mobile: boolean) {
      window.matchMedia = ((query: string) => ({
        matches: query.includes('max-width') ? mobile : query.includes('landscape') ? !mobile : false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })) as unknown as typeof window.matchMedia;
    }

    afterEach(() => setViewport(false));

    it('offers one day behind day chips, with no Calendar / Horizon pair to choose from', () => {
      setViewport(true);

      renderWithProviders(<SchedulePage />);

      expect(screen.queryByRole('tablist', { name: 'Schedule layout' })).not.toBeInTheDocument();
      expect(screen.queryByRole('tab', { name: 'Horizon' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Show week' })).not.toBeInTheDocument();
      expect(screen.getByTestId('vertical-calendar')).toBeInTheDocument();
      expect(
        screen.getByRole('tablist', { name: 'Days this week' }).querySelectorAll('[role="tab"]'),
      ).toHaveLength(7);
    });

    it('keeps now and next above the day rather than behind a second view', () => {
      setViewport(true);

      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      const endOfToday = new Date(startOfToday);
      endOfToday.setHours(23, 59, 0, 0);

      setSchedule({
        events: [
          event({
            title: 'Afternoon review',
            isAllDay: true,
            startTime: startOfToday.toISOString(),
            endTime: endOfToday.toISOString(),
          }),
        ],
      });

      renderWithProviders(<SchedulePage />);

      expect(screen.getByText('Afternoon review')).toBeInTheDocument();
      expect(screen.getByTestId('vertical-calendar')).toBeInTheDocument();
    });

    /**
     * The phone's visible window is ONE day, and the chips are what move it —
     * paging the week is not the only way the ground shifts under an open
     * drawer. Tapping Wednesday used to redraw the grid and leave the drawer
     * pointed at Monday 2pm, so "New event" or a Possibilities card landed on
     * a day that was no longer on screen.
     */
    it('lifts the selected hour above the sheet without lengthening the day', () => {
      setViewport(true);

      renderWithProviders(<SchedulePage />);

      expect(screen.getByTestId('stub-lift-selected')).toHaveTextContent('false');

      fireEvent.click(screen.getByText('stub-slot'));

      expect(screen.getByTestId('stub-lift-selected')).toHaveTextContent('true');
    });

    it('drops the slot when a day chip moves the one visible day', () => {
      setViewport(true);

      renderWithProviders(<SchedulePage />);

      fireEvent.click(screen.getByText('stub-slot'));
      expect(screen.getByTestId('slate-drawer')).toBeInTheDocument();

      const chips = within(screen.getByRole('tablist', { name: 'Days this week' })).getAllByRole('tab');
      const elsewhere = chips.find((chip) => chip.getAttribute('aria-selected') !== 'true') ?? chips[0];

      fireEvent.click(elsewhere);

      expect(screen.queryByTestId('slate-drawer')).not.toBeInTheDocument();
    });

    it('does not keep a Possibilities button or rail on the phone', () => {
      setViewport(true);
      setPlan({
        backlog: [{ key: 'unscheduled', tasks: [{ id: 't1', title: 'Call the dentist' }] }],
        backlogCount: 1,
      });

      renderWithProviders(<SchedulePage />);

      expect(screen.queryByRole('button', { name: /Possibilities/ })).not.toBeInTheDocument();
      expect(screen.queryByTestId('slate-drawer')).not.toBeInTheDocument();
    });
  });

  it('opens the slot drawer from an empty click and places a possibility there', () => {
    const placeOnDay = vi.fn().mockResolvedValue(undefined);
    setPlan({
      backlog: [{ key: 'unscheduled', tasks: [{ id: 't1', title: 'Call the dentist' }] }],
      backlogCount: 1,
      placeOnDay,
    });

    renderWithProviders(<SchedulePage />);

    expect(screen.queryByTestId('slate-drawer')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Dismiss Call the dentist')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('stub-slot'));

    expect(screen.getByTestId('slate-drawer')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add Call the dentist at this time' }));

    expect(placeOnDay).toHaveBeenCalledTimes(1);
    const at = placeOnDay.mock.calls[0][1] as Date;
    expect(placeOnDay.mock.calls[0][0]).toBe('t1');
    expect(at.getHours()).toBe(16);
    expect(at.getMinutes()).toBe(15);
  });

  /**
   * The window and the slot are one selection. Paging used to move only the
   * window, leaving the open drawer pointed at a day that had scrolled off
   * screen — so "New event" or a Possibilities card landed on last week.
   */
  it('closes the slot drawer when the visible week changes under it', () => {
    setPlan({
      backlog: [{ key: 'unscheduled', tasks: [{ id: 't1', title: 'Call the dentist' }] }],
      backlogCount: 1,
    });

    renderWithProviders(<SchedulePage />);

    fireEvent.click(screen.getByText('stub-slot'));
    expect(screen.getByTestId('slate-drawer')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Next week'));
    expect(screen.queryByTestId('slate-drawer')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('stub-slot'));
    expect(screen.getByTestId('slate-drawer')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back to today' }));
    expect(screen.queryByTestId('slate-drawer')).not.toBeInTheDocument();
  });

  /**
   * Embedded in Today, this page contributes content and no chrome.
   *
   * The positioning assertion is the one that would fail silently in the
   * browser rather than in CI: LoadingPage is `absolute inset-0 z-10`, so an
   * unpositioned wrapper sends it to the host's PageContent, and the schedule's
   * spinner covers the brief stacked below it.
   */
  describe('embedded', () => {
    it('leaves the document title to the host', () => {
      document.title = 'set by the host';

      renderWithProviders(<SchedulePage embedded />);
      expect(document.title).toBe('set by the host');

      cleanup();

      renderWithProviders(<SchedulePage />);
      expect(document.title).toContain('Schedule');
    });

    it('anchors its own overlays instead of the host page', () => {
      setSchedule({ fetching: true, events: [], rhythm: [] });

      const { container } = renderWithProviders(<SchedulePage embedded />);
      const surface = container.querySelector('.relative.flex-1');

      expect(surface).not.toBeNull();
      expect(surface).toHaveClass('relative');
    });

    it('still renders the week itself', () => {
      renderWithProviders(<SchedulePage embedded />);

      expect(screen.getByTestId('vertical-calendar')).toBeInTheDocument();
    });
  });
});

describe('SchedulePage — one schedule, not two views of it', () => {
  it('draws the calendar with no layout to pick', () => {
    renderWithProviders(<SchedulePage />);

    expect(screen.getByTestId('vertical-calendar')).toBeInTheDocument();
    expect(screen.queryByRole('tablist', { name: 'Schedule layout' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Calendar' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Horizon' })).not.toBeInTheDocument();
  });
});

/**
 * Activity / Source is two readings of the same marks. With one class and one
 * source on screen both readings are the same picture, so the control and its
 * legend are chrome for a question nothing is asking — which is what an empty
 * week showed a legend for.
 */
describe('SchedulePage — colour mode only once colour means something', () => {
  it('says nothing about colour on an empty week', () => {
    setSchedule({ events: [], rhythm: [] });

    renderWithProviders(<SchedulePage />);

    expect(screen.queryByRole('radiogroup', { name: /^Colour by/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Activity')).not.toBeInTheDocument();
    expect(screen.queryByText('Source')).not.toBeInTheDocument();
  });

  it('stays quiet when the week holds a single kind of thing', () => {
    setSchedule({ events: [event({ title: 'Standup' })] });

    renderWithProviders(<SchedulePage />);

    expect(screen.queryByRole('radiogroup', { name: /^Colour by/ })).not.toBeInTheDocument();
  });

  it('offers the toggle, with a key, once there is more than one', () => {
    setSchedule({ events: [event({ title: 'Standup' }), event({ id: 'e2', title: 'Gym session' })] });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByRole('radiogroup', { name: /^Colour by/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Activity' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('work')).toBeInTheDocument();
    expect(screen.getByText('exercise')).toBeInTheDocument();
  });

  /**
   * Clicking the toggle has to move the picture, not just the pressed state:
   * a wrong mode handed to `setColorMode` would depress Source while every chip
   * and every legend swatch stayed on activity colouring.
   */
  it('switches the whole reading when Source is picked, not just the pressed state', () => {
    setSchedule({
      events: [
        event({ title: 'Standup' }),
        event({ id: 'e2', title: 'Gym session', sourceSystem: 'google_calendar' }),
      ],
    });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByTestId('stub-color-mode')).toHaveTextContent('type');
    expect(screen.getByText('work')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Source' }));

    expect(screen.getByRole('radio', { name: 'Source' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Activity' })).toHaveAttribute('aria-checked', 'false');
    // The grid (eventColor, rhythm wash) is told, and the legend re-keys from
    // activity classes to connectors.
    expect(screen.getByTestId('stub-color-mode')).toHaveTextContent('source');
    expect(screen.getByText('Google')).toBeInTheDocument();
    expect(screen.getByText('Companion')).toBeInTheDocument();
    expect(screen.queryByText('work')).not.toBeInTheDocument();
    expect(screen.queryByText('exercise')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Activity' }));

    expect(screen.getByTestId('stub-color-mode')).toHaveTextContent('type');
    expect(screen.getByText('work')).toBeInTheDocument();
  });

  it('counts what the rhythm predicts, not only what is committed', () => {
    setSchedule({
      events: [event({ title: 'Standup' })],
      rhythm: [
        {
          date: '2026-08-05',
          dow: 'Wed',
          clusters: [
            {
              clusterId: 'c1',
              name: 'Morning gym',
              l0Class: 'EXERCISE',
              pOccur: 0.9,
              scheduled: false,
              daypartProbs: [{ label: 'morning', probability: 0.8 }],
            },
          ],
        },
      ],
    });

    renderWithProviders(<SchedulePage />);

    expect(screen.getByRole('radiogroup', { name: /^Colour by/ })).toBeInTheDocument();
  });
});

/**
 * A planned block is two things at once, and a drag has to move both.
 *
 * `rescheduleEvent` writes the event's start and end and nothing else, so
 * sending a planner chip through it moved the block and left the task's
 * `scheduledFor` on the day the block used to sit on — `taskSections` files
 * cards by that field, so the card dropped straight into Overdue, and the stale
 * past date later made `proposedTimeIsPast` strip the task's `dueAt`.
 * `placeOnDay` is the Plan page's path: `scheduleTask(startTime:)` reschedules
 * the same block AND mirrors `scheduledFor`.
 */
describe('SchedulePage — dragging a planned block moves its task too', () => {
  it('routes a planned-block chip through the mutation that re-dates the task', () => {
    const placeOnDay = vi.fn().mockResolvedValue(undefined);
    setSchedule({ events: [plannedBlock()] });
    setPlan({ placeOnDay });

    renderWithProviders(<SchedulePage />);
    fireEvent.click(screen.getByText('stub-move-planned'));

    expect(placeOnDay).toHaveBeenCalledWith('t1', MOVED_TO);
    expect(h.reschedule).not.toHaveBeenCalled();
  });

  it('leaves an ordinary calendar event on the plain reschedule path', () => {
    const placeOnDay = vi.fn().mockResolvedValue(undefined);
    setSchedule({ events: [event()] });
    setPlan({ placeOnDay });

    renderWithProviders(<SchedulePage />);
    fireEvent.click(screen.getByText('stub-move'));

    expect(h.reschedule).toHaveBeenCalledTimes(1);
    expect(placeOnDay).not.toHaveBeenCalled();
  });

  it('falls back to the plain reschedule when the block names no task', () => {
    const placeOnDay = vi.fn().mockResolvedValue(undefined);
    setSchedule({ events: [plannedBlock({ taskId: null })] });
    setPlan({ placeOnDay });

    renderWithProviders(<SchedulePage />);
    fireEvent.click(screen.getByText('stub-move-planned'));

    expect(h.reschedule).toHaveBeenCalledWith('pb1', MOVED_TO);
    expect(placeOnDay).not.toHaveBeenCalled();
  });

  it('tells the user when the task re-date is refused', async () => {
    setSchedule({ events: [plannedBlock()] });
    setPlan({ placeOnDay: vi.fn().mockRejectedValue(new Error('slot taken')) });

    renderWithProviders(<SchedulePage />);
    fireEvent.click(screen.getByText('stub-move-planned'));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/Could not move that/)),
    );
    expect(screen.queryByText(/Could not move that/)).not.toBeInTheDocument();
  });

  /**
   * An expanded recurring occurrence backs no row.
   *
   * The server computes these from the series' RRULE at read time, so the id on
   * the chip addresses nothing: `rescheduleEvent`'s findOne misses, the mutation
   * resolves null WITHOUT throwing, `run`'s catch never fires, and the refetch
   * puts the chip back where it was with nothing on screen to explain it. Say so
   * instead — and the grid drops `draggable` on these chips as well.
   */
  it('refuses to move an expanded recurring occurrence, and says why', async () => {
    const placeOnDay = vi.fn().mockResolvedValue(undefined);
    setSchedule({ events: [event({ seriesMasterId: 'master-1' })] });
    setPlan({ placeOnDay });

    renderWithProviders(<SchedulePage />);
    fireEvent.click(screen.getByText('stub-move'));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Recurring occurrences can't be moved yet."));
    expect(screen.queryByText(/Recurring occurrences can't be moved yet/)).not.toBeInTheDocument();
    expect(h.reschedule).not.toHaveBeenCalled();
    expect(placeOnDay).not.toHaveBeenCalled();
  });

  /**
   * The first chip of a repeating event is the stored row the whole series
   * hangs on, not an expanded occurrence, so it carries no `seriesMasterId`.
   * Moving it rewrote the series' start and every later occurrence followed.
   */
  it('refuses to move the stored first occurrence of a repeating event', async () => {
    setSchedule({ events: [event({ isRecurring: true })] });

    renderWithProviders(<SchedulePage />);
    fireEvent.click(screen.getByText('stub-move'));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Recurring occurrences can't be moved yet."));
    expect(h.reschedule).not.toHaveBeenCalled();
  });
});

/**
 * Which clock the week is drawn on.
 *
 * The backend places blocks in `ci.users.timezone`; the grid used to do all of
 * its arithmetic in the browser's zone and never read the profile at all, so a
 * traveller — or anyone whose laptop disagrees with their settings — saw every
 * block at the wrong hour with nothing on screen looking inconsistent.
 */
describe('SchedulePage — the week is drawn in the profile zone', () => {
  it('hands the grid the owner’s zone', () => {
    h.profileTimeZone = 'America/New_York';

    renderWithProviders(<SchedulePage />);

    expect(screen.getByTestId('stub-time-zone')).toHaveTextContent('America/New_York');
  });

  it('falls back to the browser zone when the profile has none', () => {
    h.profileTimeZone = null;

    renderWithProviders(<SchedulePage />);

    expect(screen.getByTestId('stub-time-zone')).toHaveTextContent(
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
  });

  it('falls back rather than blanking the page on a zone Intl does not know', () => {
    h.profileTimeZone = 'Mars/Olympus_Mons';

    renderWithProviders(<SchedulePage />);

    expect(screen.getByTestId('stub-time-zone')).toHaveTextContent(
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
    expect(screen.getByTestId('vertical-calendar')).toBeInTheDocument();
  });
});

describe('SchedulePage — timescales', () => {
  beforeEach(() => {
    localStorage.removeItem('ci.schedule.view');
  });

  it('starts on a week and offers Day / Week / Month / Year', () => {
    renderWithProviders(<SchedulePage />);

    const views = screen.getByRole('radiogroup', { name: 'View' });
    expect(within(views).getByRole('radio', { name: 'Week' })).toBeChecked();
    expect(
      within(views)
        .getAllByRole('radio')
        .map((radio) => radio.textContent),
    ).toEqual(['Day', 'Week', 'Month', 'Year']);
  });

  it('switches the surface and the arrows with the view, and remembers the choice', () => {
    renderWithProviders(<SchedulePage />);

    fireEvent.click(screen.getByRole('radio', { name: 'Month' }));
    expect(screen.getByRole('grid')).toBeInTheDocument();
    expect(screen.queryByTestId('vertical-calendar')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Next month')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toMatch(/^[A-Z][a-z]+ \d{4}$/);

    fireEvent.click(screen.getByRole('radio', { name: 'Year' }));
    expect(screen.getAllByRole('region')).toHaveLength(12);
    expect(screen.getByLabelText('Next year')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toMatch(/^\d{4}$/);

    fireEvent.click(screen.getByRole('radio', { name: 'Day' }));
    expect(screen.getByTestId('vertical-calendar')).toBeInTheDocument();
    expect(screen.getByLabelText('Next day')).toBeInTheDocument();

    expect(localStorage.getItem('ci.schedule.view')).toBe('day');
  });

  it('opens a day from the year, then the month from nowhere, via the keyboard', () => {
    renderWithProviders(<SchedulePage />);

    fireEvent.click(screen.getByRole('radio', { name: 'Year' }));
    const today = new Date();
    const label = today.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
    fireEvent.click(screen.getByRole('button', { name: `Open ${label}` }));

    expect(screen.getByRole('radio', { name: 'Day' })).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Back to today' })).not.toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'm' });
    expect(screen.getByRole('radio', { name: 'Month' })).toBeChecked();

    fireEvent.click(screen.getByLabelText('Next month'));
    expect(screen.getByRole('button', { name: 'Back to today' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 't' });
    expect(screen.queryByRole('button', { name: 'Back to today' })).not.toBeInTheDocument();
  });

  it("opens a day from the week's header", () => {
    renderWithProviders(<SchedulePage />);
    expect(screen.getByRole('radio', { name: 'Week' })).toBeChecked();

    fireEvent.click(screen.getByText('stub-select-day'));

    expect(screen.getByRole('radio', { name: 'Day' })).toBeChecked();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toMatch(/August 6, 2026/);
  });

  it('ignores the shortcuts while typing', () => {
    renderWithProviders(<SchedulePage />);
    const input = document.createElement('input');
    document.body.appendChild(input);

    fireEvent.keyDown(input, { key: 'y' });

    expect(screen.getByRole('radio', { name: 'Week' })).toBeChecked();
    input.remove();
  });
});
