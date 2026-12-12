import { Calendar } from '@ci/shadcn';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// How far the shared Calendar lets you page. With month and year dropdowns and no
// bounds of its own, react-day-picker offers the last 100 years and stops at the
// end of the current one, so a date next year could not be reached at all.
describe('Calendar (shadcn primitive): reachable months', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 12, 12));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const yearsOffered = () =>
    within(screen.getByRole('combobox', { name: 'Choose the Year' }))
      .getAllByRole('option')
      .map((option) => (option as HTMLOptionElement).value);

  it('offers 1900 to ten years ahead in the year dropdown and pages past December', () => {
    render(<Calendar mode="single" captionLayout="dropdown" />);

    const years = yearsOffered();
    expect([years[0], years.at(-1)]).toEqual(['1900', '2036']);

    const next = screen.getByRole('button', { name: 'Go to the Next Month' });
    expect(next).not.toHaveAttribute('aria-disabled');
    fireEvent.click(next);
    expect(screen.getByRole('button', { name: /January 15th, 2027/ })).toBeInTheDocument();
  });

  it('applies the same bounds to a years-only dropdown', () => {
    render(<Calendar mode="single" captionLayout="dropdown-years" />);

    const years = yearsOffered();
    expect([years[0], years.at(-1)]).toEqual(['1900', '2036']);
  });

  it("keeps a caller's own bounds", () => {
    render(
      <Calendar
        mode="single"
        captionLayout="dropdown"
        startMonth={new Date(2020, 0)}
        endMonth={new Date(2028, 11)}
      />,
    );

    const years = yearsOffered();
    expect([years[0], years.at(-1)]).toEqual(['2020', '2028']);
  });

  it("builds the default bounds in the calendar's own time zone", () => {
    // Pago Pago is UTC-11, west of any zone this suite runs in. A bound made at
    // local midnight on the 1st lands on the last day of the month before there.
    render(
      <Calendar
        mode="single"
        captionLayout="dropdown"
        timeZone="Pacific/Pago_Pago"
        defaultMonth={new Date(2036, 11, 15, 12)}
      />,
    );

    const years = yearsOffered();
    expect([years[0], years.at(-1)]).toEqual(['1900', '2036']);
    expect(screen.getByRole('combobox', { name: 'Choose the Month' })).toHaveValue('11');
  });

  it('leaves the plain caption without bounds', () => {
    render(<Calendar mode="single" defaultMonth={new Date(2050, 11)} />);

    expect(screen.queryByRole('combobox', { name: 'Choose the Year' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to the Next Month' })).not.toHaveAttribute('aria-disabled');
  });
});
