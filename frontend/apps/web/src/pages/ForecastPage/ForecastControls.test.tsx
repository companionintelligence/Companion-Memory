import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ForecastControls } from './ForecastControls';

const h = vi.hoisted(() => ({
  request: vi.fn(),
  auth: { ready: true, authToken: 'first', headers: { Authorization: 'Bearer first' } },
}));

vi.mock('@/hooks', () => ({ useSessionAuth: () => h.auth }));
vi.mock('@ci/common', async (original) => ({
  ...(await original<typeof import('@ci/common')>()),
  fetchJson: h.request,
}));

const settings = {
  training: false,
  assistant: false,
  places: true,
  metrics: true,
  calendar: true,
  paused: false,
};
const report = {
  lastSharedWith: 'task suggestions',
  lastShared: '2027-01-01T12:00:00Z',
  model: 2,
  scored: 2,
  routine: 1,
  total: 3,
  calendar: null,
  rated: 0,
  useful: 0,
  interruptions: 0,
  latest: { id: 'own', date: '2027-01-01', vote: null },
};
const page = <ForecastControls>Personal timeline</ForecastControls>;

beforeEach(() => {
  h.auth = { ready: true, authToken: 'first', headers: { Authorization: 'Bearer first' } };
  h.request.mockReset();
});

describe('Personal forecast settings', () => {
  it('hides the timeline while pausing and respects saved opt-ins on resume', async () => {
    const active = { ...settings, training: true };
    h.request
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce({ ...active, paused: true })
      .mockResolvedValueOnce(active);
    render(page);
    await screen.findByText('Personal timeline');
    fireEvent.click(screen.getByRole('button', { name: 'Pause forecasts' }));
    expect(screen.queryByText('Personal timeline')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume forecasts' }));
    await screen.findByText('Personal timeline');
    expect(screen.getByLabelText('Learn from my activity history')).toHaveAttribute('aria-checked', 'true');
    expect(h.request.mock.calls.slice(1).map(([, options]) => JSON.parse(options.body))).toEqual([
      { paused: true },
      { paused: false },
    ]);
  });

  it('keeps owner feedback distinct from incomplete machine results and updates only one switch', async () => {
    h.request
      .mockResolvedValueOnce(settings)
      .mockResolvedValueOnce(report)
      .mockResolvedValueOnce({ ...settings, assistant: true })
      .mockResolvedValueOnce({
        ...report,
        rated: 1,
        interruptions: 1,
        latest: { ...report.latest, vote: 'interruption' },
      });
    render(page);
    fireEvent.click(await screen.findByText('Sources, sharing and results'));
    await screen.findByText(/Calendar comparison unavailable/);
    expect(screen.getByText(/last supplied to task suggestions/)).toBeInTheDocument();
    expect(screen.getByText(/retrospective machine labels/)).toHaveTextContent('2 of 3');
    expect(screen.getByText(/15-minute slot in UTC/)).toBeInTheDocument();
    const permission = screen.getByLabelText(/Use forecasts in chat/);
    fireEvent.click(permission);
    await waitFor(() => expect(permission).toHaveAttribute('aria-checked', 'true'));
    expect(JSON.parse(h.request.mock.calls[2]![1].body)).toEqual({ assistant: true });
    fireEvent.click(screen.getByRole('button', { name: 'Unwanted interruption' }));
    await screen.findByText(/including 0 useful and 1 unwanted/);
    expect(JSON.parse(h.request.mock.calls[3]![1].body)).toEqual({ id: 'own', vote: 'interruption' });
  });

  it('fails closed on a rejected preference change and clears data on account changes', async () => {
    h.request
      .mockResolvedValueOnce(settings)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...settings, paused: true });
    const view = render(page);
    await screen.findByText('Personal timeline');
    fireEvent.click(screen.getByRole('button', { name: 'Pause forecasts' }));
    await screen.findByRole('alert');
    expect(screen.queryByText('Personal timeline')).toBeNull();
    expect(screen.queryByText('Forecasts paused for you')).toBeNull();
    h.auth = { ready: true, authToken: 'second', headers: { Authorization: 'Bearer second' } };
    view.rerender(<ForecastControls>Second timeline</ForecastControls>);
    expect(screen.queryByText('Second timeline')).toBeNull();
    await screen.findByText('Forecasts paused for you');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(h.request.mock.calls[0]![1].signal.aborted).toBe(true);
  });
});
