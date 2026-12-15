import type { ReactNode } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SpacesPage from './SpacesPage';

const request = vi.hoisted(() => vi.fn());

vi.mock('@ci/common', () => ({
  fetchJson: request,
  getApiBaseUrl: () => '',
  usePageTitle: vi.fn(),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => [{ authToken: 'test-session', subject: 'reader' }],
}));
vi.mock('@/components/layout', () => ({
  PageContent: ({ children }: { children: ReactNode }) => children,
}));

const place = { id: 'garden', name: 'Garden', revision: 3, simulated: true, owner: false };
const citation = { scanId: 'source', objectId: 'one', capturedAt: null, confidence: 0.8, source: 'manual' };

describe('Scanned Places', () => {
  beforeEach(() => {
    request.mockReset();
  });

  it('cites counted objects for a recipient and clears the last answer on denial', async () => {
    request
      .mockResolvedValueOnce({ recipientId: 'reader', spaces: [place] })
      .mockResolvedValueOnce({
        revision: 3,
        reviewedObjects: 1,
        unlinkedSightings: 2,
        rows: [{ id: 'bed-1', label: 'flower bed', observations: [citation] }],
      })
      .mockRejectedValueOnce(new Error('revoked'));
    render(<SpacesPage />);
    const question = await screen.findByLabelText('Question');
    expect(screen.queryByText('Share this Place')).toBeNull();
    fireEvent.change(question, { target: { value: 'count' } });
    fireEvent.click(screen.getByText('Ask Memory'));
    expect(await screen.findByText('1 reviewed object · 2 sightings')).toBeTruthy();
    expect(screen.getByText('manual · Scan source · Object one')).toBeTruthy();
    expect(request).toHaveBeenLastCalledWith(
      '/api/spaces/garden/ask',
      expect.objectContaining({
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify({ mode: 'count', offset: 0, revision: 3 }),
      }),
    );
    fireEvent.click(screen.getByText('Ask Memory'));
    expect(await screen.findByText(/access may have changed/)).toBeTruthy();
    expect(screen.queryByText('flower bed')).toBeNull();
  });

  it('sends an account ID and a facts grant for a person without issuing a client key', async () => {
    request
      .mockResolvedValueOnce({ recipientId: 'reader', spaces: [{ ...place, owner: true }] })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ token: null })
      .mockResolvedValueOnce([]);
    render(<SpacesPage />);
    const recipient = await screen.findByLabelText('Recipient’s Memory account ID');
    fireEvent.change(recipient, { target: { value: '  guest  ' } });
    fireEvent.change(screen.getByLabelText('Access name'), { target: { value: 'Visitor' } });
    fireEvent.click(screen.getByText('Share Place'));
    expect(await screen.findByText(/Shared. The recipient/)).toBeTruthy();
    const [, init] = request.mock.calls.find(([url]) => url.endsWith('/share'))!;
    expect(JSON.parse(init.body)).toEqual({
      purpose: 'person',
      label: 'Visitor',
      days: 7,
      scope: 'facts',
      recipientId: 'guest',
    });
    expect(screen.queryByLabelText('Private key')).toBeNull();
  });
});
