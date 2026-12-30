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

  it('can ask a linked Memory with no local Places and clears replies when switching accounts', async () => {
    request
      .mockResolvedValueOnce({ recipientId: 'reader', spaces: [] })
      .mockResolvedValueOnce([
        { id: 'one', name: 'One', handle: 'peer' },
        { id: 'two', name: 'Two', handle: 'peer2' },
      ])
      .mockResolvedValueOnce({ spaces: [place] })
      .mockResolvedValueOnce({
        revision: 3,
        matched: 1,
        rows: [{ id: 'bed-1', label: 'Flower bed', observations: [citation] }],
      });
    render(<SpacesPage />);
    fireEvent.click(await screen.findByText('View linked Memories'));
    await screen.findByText('One · peer');
    const account = screen.getByLabelText('Linked account');
    fireEvent.change(account, { target: { value: 'one' } });
    fireEvent.click(screen.getByText('Check shared Places'));
    fireEvent.click(await screen.findByText('Ask Memory'));
    expect(await screen.findByText('Flower bed')).toBeTruthy();
    expect(screen.queryByText('Share this Place')).toBeNull();
    const [url, options] = request.mock.calls.at(-1)!;
    expect(url).toBe('/api/spaces/peers/query');
    expect(JSON.parse(options.body)).toMatchObject({
      peerId: 'one',
      request: { action: 'ask', id: place.id, question: { revision: 3 } },
    });
    fireEvent.change(account, { target: { value: 'two' } });
    expect(screen.queryByText('Flower bed')).toBeNull();
    expect(screen.queryByText('Ask Memory')).toBeNull();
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

  it('lets the owner open a mapped object without putting a Place, key or location in the link and compare earlier reviews', async () => {
    request
      .mockResolvedValueOnce({ recipientId: 'reader', spaces: [{ ...place, owner: true }] })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({
        revision: 3,
        matched: 1,
        rows: [
          {
            id: 'bed-1',
            label: 'Flower bed',
            geo: { lon: 1, lat: 2, approximate: true, accuracyM: null },
            focusRef: 'f'.repeat(64),
          },
        ],
      })
      .mockResolvedValueOnce({ revision: 3, matched: 0, since: 1, priorCount: 2, currentCount: 2, rows: [] });
    render(<SpacesPage />);
    fireEvent.click(await screen.findByText('Ask Memory'));
    const link = await screen.findByText('Show in Compass');
    expect(link.getAttribute('href')).toBe('https://xr.ci.computer/#focus=' + 'f'.repeat(64));
    fireEvent.change(screen.getByLabelText('Question'), { target: { value: 'changes' } });
    fireEvent.change(screen.getByLabelText('Compare revision 3 with'), { target: { value: '1' } });
    fireEvent.click(screen.getByText('Ask Memory'));
    expect(await screen.findByText(/A missing review/)).toBeTruthy();
    const [url, options] = request.mock.calls.at(-1)!;
    expect(url).toBe('/api/spaces/garden/compare');
    expect(JSON.parse(options.body)).toMatchObject({ since: 1, revision: 3, mode: 'changes' });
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
