import type { MockedResponse } from '@apollo/client/testing';
import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { makeFragmentData } from '@/graphql';
import {
  GET_CONTENT_DOCUMENT,
  GET_FILE_TEXT_COVERAGE,
} from '@/pages/MemoryPage/Components/EntityDetails/DocumentSearchStatus';
import { RICH_MEDIA_FRAGMENT } from '@/pages/MemoryPage/Components/EntityDetails/RichMediaCard';
import { mockQuery } from '@/test/gql';
import { renderWithProviders } from '@/test/renderWithProviders';

import { ContentPage, GET_CONTENT } from './ContentPage';

vi.mock('@/hooks/useSessionAuth', () => ({ useSessionAuth: () => ({ ready: true }) }));
vi.mock('@/components/ChatWithAgent', () => ({ ChatWithAgentMenu: () => null }));
vi.mock('@/components/EntityEvolution/EntityEvolutionPanel', () => ({ EntityEvolutionPanel: () => null }));
vi.mock('@/components/EntityGraph', () => ({ EntityGraph: () => null }));
vi.mock('@/components/EntityRelationshipCards/EntityRelationshipCards', () => ({
  EntityRelationshipCards: () => null,
}));
vi.mock('@/components/EntityTagsDescriptionCard', () => ({
  EntityEditToggle: () => null,
  EntityTagsDescriptionCard: () => null,
}));

const RAW_ID = 'ct-1';
// The route carries the raw id; the page re-encodes it with
// `GlobalUID.encode('content', id)` before querying.
const CONTENT_ID = btoa('content:ct-1');

function renderPage(...mocks: MockedResponse[]) {
  return renderWithProviders(<ContentPage />, {
    path: '/content/:id',
    route: `/content/${RAW_ID}`,
    mocks,
  });
}

describe('ContentPage', () => {
  it('opens the stored PDF and shows its search status on a direct visit', async () => {
    const link = {
      __typename: 'ContentType' as const,
      id: CONTENT_ID,
      mimetype: 'application/pdf',
      mediaUrl: '/companion/key',
    };
    const externalId = '01a04136-0ced-7697-99d9-000000000001';
    const fileId = btoa(`file:${externalId}`);
    renderPage(
      mockQuery(
        GET_CONTENT,
        { id: CONTENT_ID },
        {
          content: {
            ...link,
            title: 'Letter',
            text: null,
            contentUrl: null,
            sourceUrl: null,
            previewUrl: null,
            playbackUrl: null,
            playbackContentType: null,
            ...makeFragmentData({ player: null, unfurl: null }, RICH_MEDIA_FRAGMENT),
            tags: [],
          },
        },
      ),
      mockQuery(GET_CONTENT_DOCUMENT, { id: CONTENT_ID }, { content: { ...link, externalId } }),
      mockQuery(
        GET_FILE_TEXT_COVERAGE,
        { id: fileId },
        {
          file: {
            __typename: 'FileType',
            id: fileId,
            textCoverage: {
              __typename: 'FileTextCoverageType',
              status: 'processing',
              reason: null,
              chunks: 0,
              textIndexed: 0,
              withoutTerms: 0,
              embedded: 0,
              mobileIndexed: 0,
            },
          },
        },
      ),
    );
    expect(await screen.findByText('Extracting text…')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/static/companion/key');
  });

  /**
   * The page dropped the query's `error`, so a 500, a dead connection or an
   * expired session all landed on the "Content not found" empty state — the
   * appliance telling the owner their own data does not exist. The shared
   * ErrorState says the fetch failed instead, and offers a retry.
   */
  it('renders the shared ErrorState with a retry when the query fails, not the not-found state', async () => {
    renderPage(mockQuery(GET_CONTENT, { id: CONTENT_ID }, { error: new Error('network down') }));

    expect(await screen.findByText('Could not load this content')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByText('Content not found')).not.toBeInTheDocument();
  });

  it('still says "Content not found" when the server answers with no such record', async () => {
    renderPage(mockQuery(GET_CONTENT, { id: CONTENT_ID }, { content: null }));

    expect(await screen.findByText('Content not found')).toBeInTheDocument();
    expect(screen.queryByText('Could not load this content')).not.toBeInTheDocument();
  });
});
