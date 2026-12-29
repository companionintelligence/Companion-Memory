import { describe, expect, it } from 'vitest';

import { renderWithProviders } from '@/test/renderWithProviders';

import { UserMessage } from './UserMessage';

describe('UserMessage', () => {
  it('renders the message content as markdown', () => {
    const { getByText } = renderWithProviders(<UserMessage content="hello **there**" />);

    expect(getByText('there').tagName).toBe('STRONG');
  });

  it('styles lists and links in both colour modes', () => {
    const { getByRole } = renderWithProviders(<UserMessage content={'- one\n- two'} />);

    expect(getByRole('list').closest('.prose')).toHaveClass('prose-current');
  });

  it('lets mobile messages use the conversation width while retaining the desktop cap', () => {
    const { container } = renderWithProviders(<UserMessage content="hi" />);

    expect(container.firstElementChild).toHaveClass('max-w-[94%]', 'device:max-w-[40%]', 'rounded-xl');
  });

  it('is the green of the primary buttons in dark mode, not the bright mint --primary', () => {
    const { container } = renderWithProviders(<UserMessage content="hi" />);

    expect(container.firstElementChild).toHaveClass('dark:bg-phthalo', 'dark:text-ci-button-foreground');
  });

  it('renders a timestamp when createdAt is provided', () => {
    const createdAt = '2026-01-15T10:00:00Z';
    const { container } = renderWithProviders(<UserMessage content="hi" createdAt={createdAt} />);

    expect(container.textContent).toContain(new Date(createdAt).toLocaleString());
    // Its colour comes from the bubble, which is not --primary in dark mode.
    expect(container.querySelector('.text-right')).not.toHaveClass('text-primary-foreground');
  });

  it('omits the timestamp when createdAt is absent', () => {
    const { container } = renderWithProviders(<UserMessage content="hi" />);

    // Only the message text, no trailing date row.
    expect(container.querySelector('.text-right')).toBeNull();
  });
});
