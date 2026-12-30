import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { ActivityTimelineRail } from './ActivityTimelineRail';

vi.mock('@apollo/client/react', () => ({
  useQuery: () => ({
    data: { activityTimeline: [{ date: '2001-01-01', count: 7 }] },
  }),
}));

function Location() {
  const { search } = useLocation();

  return <output>{search}</output>;
}

function renderRail() {
  render(
    <MemoryRouter initialEntries={['/memory/events?when=last-week&search=dogs']}>
      <ActivityTimelineRail />
      <Location />
    </MemoryRouter>,
  );
}

function filterByDay(day: string) {
  fireEvent.change(screen.getByLabelText('Filter by day'), { target: { value: day } });
  fireEvent.click(screen.getByRole('button', { name: 'Go to day' }));
}

function cell(date: string) {
  const day = document.querySelector<HTMLButtonElement>(`button[data-day="${date}"]`);
  if (!day) {
    throw new Error(`No cell for ${date}`);
  }

  return day;
}

function params() {
  return new URLSearchParams(screen.getByRole('status').textContent ?? '');
}

describe('ActivityTimelineRail', () => {
  it('lets the date field select a whole local day, replacing only the rolling date', () => {
    renderRail();
    const field = screen.getByLabelText('Filter by day');
    field.focus();
    filterByDay('2001-01-01');

    expect(field).toHaveFocus();
    const current = params();
    expect(current.get('from')).toBe(new Date(2001, 0, 1).toISOString());
    expect(current.get('to')).toBe(new Date(2001, 0, 1, 23, 59, 59, 999).toISOString());
    expect(current.has('when')).toBe(false);
    expect(current.get('search')).toBe('dogs');
    expect(cell('2001-01-01')).toHaveAccessibleName(/^7 on /);
    expect(cell('2001-01-01')).toHaveAttribute('aria-pressed', 'true');
    expect(cell('2001-01-01')).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('group', { name: 'Activity by day' })).toHaveAccessibleDescription(/arrow keys/);
  });

  it('roves a single tab stop across days and offscreen weeks before activation', () => {
    renderRail();
    filterByDay('2010-05-05');

    cell('2010-05-05').focus();
    fireEvent.keyDown(cell('2010-05-05'), { key: 'ArrowDown' });
    expect(cell('2010-04-28')).toHaveFocus();
    fireEvent.keyDown(cell('2010-04-28'), { key: 'ArrowUp' });
    expect(cell('2010-05-05')).toHaveFocus();
    fireEvent.keyDown(cell('2010-05-05'), { key: 'ArrowLeft' });
    expect(cell('2010-05-04')).toHaveFocus();
    fireEvent.keyDown(cell('2010-05-04'), { key: 'ArrowRight' });
    expect(cell('2010-05-05')).toHaveFocus();
    fireEvent.keyDown(cell('2010-05-05'), { key: 'End' });
    expect(cell('2010-05-08')).toHaveFocus();
    expect(document.querySelectorAll('button[data-day][tabindex="0"]')).toHaveLength(1);
    expect(cell('2010-05-05')).toHaveAttribute('aria-pressed', 'true');

    // Native button activation by keyboard and AT has a zero click count.
    fireEvent.click(cell('2010-05-08'), { detail: 0 });
    expect(cell('2010-05-08')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Filter by day')).toHaveValue('2010-05-08');
    fireEvent.keyDown(cell('2010-05-08'), { key: 'Home' });
    fireEvent.click(cell('2010-05-02'), { detail: 0, shiftKey: true });
    expect(params().get('from')).toBe(new Date(2010, 4, 2).toISOString());
    expect(params().get('to')).toBe(new Date(2010, 4, 8, 23, 59, 59, 999).toISOString());
  });

  it('keeps a touch range intact after click and ignores cancelled drags', () => {
    renderRail();
    filterByDay('2010-05-05');
    const previous = params().toString();

    fireEvent.pointerDown(cell('2010-05-06'), { pointerType: 'touch', button: 0 });
    fireEvent.pointerCancel(window);
    fireEvent.pointerUp(window);
    expect(params().toString()).toBe(previous);
    fireEvent.pointerDown(cell('2010-05-06'), { pointerType: 'touch', button: 0 });
    fireEvent.pointerEnter(cell('2010-05-08'), { pointerType: 'touch' });
    fireEvent.pointerUp(window);
    fireEvent.click(cell('2010-05-08'), { detail: 1 });
    expect(params().get('from')).toBe(new Date(2010, 4, 6).toISOString());
    expect(params().get('to')).toBe(new Date(2010, 4, 8, 23, 59, 59, 999).toISOString());
    expect(cell('2010-05-07')).toHaveAttribute('aria-pressed', 'true');
  });
});
