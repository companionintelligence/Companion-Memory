import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { readAnswerChecks } from '@/lib/answerChecks';
import { GET_DRAWER_NODE } from '@/pages/MemoryPage/Components/EntityDetails/drawerNode';
import { renderWithProviders } from '@/test/renderWithProviders';

import { AnswerCheckUser, GroundingSources, parseGrounding } from './GroundingSources';

vi.mock('@/components/ChatWithAgent', () => ({ ChatWithAgentMenu: () => null }));
vi.mock('@/components/FollowUps/SaveFollowUp', () => ({
  SaveFollowUp: ({ userId }: { userId: string }) => <button>Save follow-up for {userId}</button>,
}));
vi.mock('@/components/EntityRelationshipCards/EntityRelationshipCards', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/EntityRelationshipCards/EntityRelationshipCards')>();

  return { ...actual, EntityRelationshipCards: () => null };
});

const grounding = {
  status: 'retrieved',
  sources: [
    { citation: 1, text: 'Coffee with Sam on Tuesday', voice: 'own', ref: { type: 'note', id: 'note-1' } },
  ],
  citations: { cited: [1], invalid: [] },
};

describe('answer grounding disclosure', () => {
  it('shows admitted sources with a real source link, without claiming factual verification', () => {
    render(
      <MemoryRouter>
        <GroundingSources value={grounding} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('View 1 memory source'));
    expect(screen.getByText('Coffee with Sam on Tuesday')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open source' })).toHaveAttribute('href', '/notes/note-1');
    expect(screen.getByText(/does not verify every claim/)).toBeInTheDocument();
  });

  it('makes retrieval failures and invalid model citations visible', () => {
    render(
      <GroundingSources
        value={{ ...grounding, status: 'timeout', sources: [], citations: { cited: [99], invalid: [99] } }}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Memory lookup timed out');
    expect(screen.getByText(/could not be verified: \[M99\]/)).toBeInTheDocument();
  });

  it('ignores malformed wire metadata rather than breaking the transcript', () => {
    expect(parseGrounding({ status: '__proto__', sources: [] })).toBeNull();
    expect(parseGrounding({ status: 'retrieved', sources: [null, { ref: {} }] })?.sources).toEqual([]);
  });
});

describe('owner checks against an original', () => {
  const id = '019fd7c0-641c-76dd-8ed7-a5053faff6f1';
  const globalId = btoa(`content:${id}`);
  function renderCheck(available = true, invalid = false) {
    window.localStorage.clear();
    const source = {
      citation: 1,
      text: 'Snippet about the pier',
      voice: 'own',
      ref: { type: 'content', id, at: '2026-04-25T10:00:00Z' },
    };
    const value = {
      status: 'retrieved',
      sources: [source],
      citations: { cited: invalid ? [1, 9] : [1], invalid: invalid ? [9] : [] },
    };
    const original = {
      __typename: 'ContentType' as const,
      id: globalId,
      tags: [],
      galleryMimetype: 'text/html',
      galleryTitle: 'Pier article',
      galleryContentUrl: 'https://example.test/pier',
      galleryContentSourceUrl: null,
      galleryPreviewUrl: null,
      galleryFileUrl: null,
      galleryMediaSize: null,
      title: 'Pier article',
      text: 'Full article about the pier',
      contentUrl: 'https://example.test/pier',
      sourceUrl: null,
      mimetype: 'text/html',
      mediaUrl: null,
      previewUrl: null,
    };
    renderWithProviders(
      <AnswerCheckUser.Provider value="reader">
        <GroundingSources value={value} />
      </AnswerCheckUser.Provider>,
      {
        mocks: [
          {
            request: { query: GET_DRAWER_NODE, variables: { id: globalId } },
            result: { data: { node: available ? original : null } },
          },
        ],
      },
    );
    fireEvent.click(screen.getByText('View 1 memory source'));
    expect(screen.queryByRole('button', { name: 'Useful answer' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check source' }));
  }

  async function readOriginal() {
    expect(
      await screen.findByText('Full article about the pier', {}, { timeout: 10_000 }),
    ).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
  }

  it('opens the saved original and records only a self-reported useful check', async () => {
    renderCheck();
    await readOriginal();
    fireEvent.click(await screen.findByRole('button', { name: 'Useful answer' }));
    expect(readAnswerChecks('reader')?.firstUsefulAt).toBeGreaterThan(0);
    expect(JSON.stringify(readAnswerChecks('reader'))).not.toContain('pier');
  }, 15_000);

  it('disallows confirmation if a citation is invalid and lets the reader flag a missing detail', async () => {
    renderCheck(true, true);
    await readOriginal();
    fireEvent.click(await screen.findByRole('button', { name: 'Missing a detail' }));
    expect(screen.queryByRole('button', { name: 'Useful answer' })).toBeNull();
    expect(screen.getByText('Save follow-up for reader')).toBeInTheDocument();
    expect(readAnswerChecks('reader')?.firstUsefulAt).toBeNull();
  }, 15_000);

  it('never offers to verify a deleted or unavailable record', async () => {
    renderCheck(false);
    expect(
      await screen.findByText('This record could not be opened.', {}, { timeout: 10_000 }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('group', { name: 'Check this answer' })).toBeNull();
    expect(readAnswerChecks('reader')).toBeNull();
  }, 15_000);

  it('links a message to its own original and keeps an unsupported type inert', () => {
    const sources = [
      { citation: 1, text: 'Message', voice: 'own', ref: { type: 'communication', id: 'm-1' } },
      { citation: 2, text: 'Unknown', voice: 'own', ref: { type: '__proto__', id: 'x' } },
    ];
    render(
      <MemoryRouter>
        <GroundingSources value={{ ...grounding, sources }} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('View 2 memory sources'));
    expect(screen.getByRole('link', { name: 'Open source' })).toHaveAttribute('href', '/communications/m-1');
  });
});
