import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ClusterList } from './ClusterList';

describe('ClusterList', () => {
  const items = Array.from({ length: 10_000 }, (_, i) => i + 1);

  it('formats and mounts only one page of a full-library group, even after paging', () => {
    const renderItem = vi.fn((id: number) => <div key={id}>Event {id}</div>);

    render(<ClusterList items={items} renderItem={renderItem} />);
    expect(renderItem).toHaveBeenCalledTimes(30);
    expect(screen.getByRole('status')).toHaveTextContent('1–30 of ' + items.length.toLocaleString());
    expect(screen.getByRole('button', { name: 'Previous pins' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Next pins' }));
    expect(renderItem).toHaveBeenCalledTimes(60);
    expect(screen.queryByText('Event 1')).not.toBeInTheDocument();
    expect(screen.getByText('Event 31')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Previous pins' }));
    expect(screen.getByText('Event 1')).toBeVisible();
  });

  it('returns keyboard focus to the start of a new page when the paging control becomes disabled', () => {
    const renderItem = (id: number) => <button key={id}>Event {id}</button>;

    render(<ClusterList items={items.slice(0, 31)} renderItem={renderItem} />);
    const next = screen.getByRole('button', { name: 'Next pins' });
    next.focus();
    fireEvent.click(next, { detail: 0 });
    expect(next).toBeDisabled();
    expect(screen.getByRole('group', { name: 'Pins 31–31 of 31' })).toHaveFocus();
    const previous = screen.getByRole('button', { name: 'Previous pins' });
    previous.focus();
    fireEvent.click(previous, { detail: 0 });
    expect(previous).toBeDisabled();
    expect(screen.getByRole('group', { name: 'Pins 1–30 of 31' })).toHaveFocus();
  });

  it('keeps the last partial page reachable without adding controls to small groups', () => {
    const renderItem = (id: number) => <div key={id}>Event {id}</div>;
    const { rerender } = render(<ClusterList items={items.slice(0, 31)} renderItem={renderItem} />);

    fireEvent.click(screen.getByRole('button', { name: 'Next pins' }));
    expect(screen.getByText('Event 31')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Next pins' })).toBeDisabled();

    rerender(<ClusterList items={items.slice(0, 2)} renderItem={renderItem} />);
    expect(screen.getByText('Event 1')).toBeVisible();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
