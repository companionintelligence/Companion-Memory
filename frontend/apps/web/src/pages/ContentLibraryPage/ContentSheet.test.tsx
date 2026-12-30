import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { gql } from '@/graphql';
import {
  GET_CONTENT_DOCUMENT,
  GET_FILE_TEXT_COVERAGE,
} from '@/pages/MemoryPage/Components/EntityDetails/DocumentSearchStatus';
import { renderWithProviders } from '@/test/renderWithProviders';

import { ContentSheet } from './ContentSheet';

vi.mock('@/hooks/useSessionAuth', () => ({ useSessionAuth: () => ({ ready: true }) }));

vi.mock('@/components/ChatWithAgent', () => ({
  ChatWithAgentMenu: () => null,
}));

// The relationship cards need the auth context for the REST graph endpoints; the drawer body is what's under test.
vi.mock('@/components/EntityRelationshipCards/EntityRelationshipCards', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/EntityRelationshipCards/EntityRelationshipCards')>();

  return { ...actual, EntityRelationshipCards: () => null };
});

const GET_CONTENT_SHEET = gql(`
  query GetContentSheet($id: ID!) {
    content(id: $id) {
      __typename
      id
      tags {
        label
      }
      ...ContentGridItemData
      ...TableContentRowData
    }
  }
`);

const CONTENT_UUID = '019fd7c0-641c-76dd-8ed7-a5053faff6f1';
const CONTENT_GLOBAL_ID = btoa(`content:${CONTENT_UUID}`);

const contentMock = {
  request: { query: GET_CONTENT_SHEET, variables: { id: CONTENT_GLOBAL_ID } },
  result: {
    data: {
      content: {
        __typename: 'ContentType' as const,
        id: CONTENT_GLOBAL_ID,
        tags: [],
        title: 'Holiday photo',
        text: 'On the pier',
        mimetype: 'image/jpeg',
        contentUrl: 'https://example.test/pier',
        sourceUrl: null,
        previewUrl: null,
        mediaUrl: null,
        mediaFilename: null,
        mediaSize: null,
        sourceType: null,
        sourceSystem: null,
        sourceId: null,
        createdAt: '2026-08-01T00:00:00.000Z',
        player: null,
        unfurl: null,
      },
    },
  },
};

describe('ContentSheet', () => {
  /**
   * Regression: the shared drawer body read the explorer's entity-service
   * context and threw outside it, so clicking a tile routed to
   * /memory/content/:id and nothing opened.
   */
  it('opens the details drawer for the routed content row', async () => {
    renderWithProviders(
      <ContentSheet contentId={CONTENT_GLOBAL_ID} onClose={vi.fn()} onChanged={vi.fn()} />,
      {
        mocks: [contentMock],
      },
    );

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Holiday photo' })).toBeInTheDocument();

    // The full-page control routes in place, never `target="_blank"`: a new tab
    // left the Capacitor build for Safari (issue #2311). See EntityDetailScaffold.
    const fullPage = screen.getByRole('link', { name: /open full page/i });

    expect(fullPage).toHaveAttribute('href', `/content/${CONTENT_UUID}`);
    expect(fullPage).not.toHaveAttribute('target');

    // The content's own web URL is genuinely external, so it still opens out.
    const external = screen.getByRole('link', { name: 'https://example.test/pier' });

    expect(external).toHaveAttribute('href', 'https://example.test/pier');
    expect(external).toHaveAttribute('target', '_blank');
  });

  it('uses the file linked to the open PDF, never the storage key or the content ID', async () => {
    const externalId = '01a04136-0ced-7697-99d9-000000000001';
    const fileId = btoa(`file:${externalId}`);
    const mediaUrl = '/companion/01a04136-0ced-7697-99d9-000000000002?signature=sig';
    const next = btoa('content:01a04136-0ced-7697-99d9-000000000003');
    const sheet = (id: string) => <ContentSheet contentId={id} onClose={vi.fn()} onChanged={vi.fn()} />;
    const pdf = {
      ...contentMock.result.data.content,
      title: 'Letter.pdf',
      mimetype: 'application/pdf',
      mediaUrl,
    };
    const { rerender } = renderWithProviders(sheet(CONTENT_GLOBAL_ID), {
      mocks: [
        { request: contentMock.request, result: { data: { content: pdf } } },
        {
          request: { query: GET_CONTENT_SHEET, variables: { id: next } },
          result: { data: { content: { ...pdf, id: next, title: 'Next document' } } },
        },
        {
          request: { query: GET_CONTENT_DOCUMENT, variables: { id: next } },
          result: { data: { content: null } },
        },
        {
          request: { query: GET_CONTENT_DOCUMENT, variables: { id: CONTENT_GLOBAL_ID } },
          result: {
            data: {
              content: {
                __typename: 'ContentType',
                id: CONTENT_GLOBAL_ID,
                externalId,
                mediaUrl,
                mimetype: 'application/pdf',
              },
            },
          },
        },
        {
          request: { query: GET_FILE_TEXT_COVERAGE, variables: { id: fileId } },
          result: {
            data: {
              file: {
                __typename: 'FileType',
                id: fileId,
                textCoverage: {
                  __typename: 'FileTextCoverageType',
                  status: 'completed',
                  reason: null,
                  chunks: 8,
                  textIndexed: 7,
                  withoutTerms: 1,
                  embedded: 6,
                  mobileIndexed: 5,
                },
              },
            },
          },
        },
      ],
    });
    expect(await screen.findByText('8 passages extracted')).toBeVisible();
    expect(screen.getByText('7 of 8')).toBeVisible();
    expect(screen.getByText('6 of 8')).toBeVisible();
    expect(screen.getByText('5 of 8')).toBeVisible();

    // Moving within the drawer must clear the previous file immediately.
    rerender(sheet(next));
    expect(screen.queryByText('8 passages extracted')).toBeNull();
    expect(await screen.findByRole('heading', { name: 'Next document' })).toBeVisible();
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Document search' })).toBeNull());
  });

  it('renders nothing when no row is routed', () => {
    renderWithProviders(<ContentSheet contentId={null} onClose={vi.fn()} onChanged={vi.fn()} />, {
      mocks: [],
    });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
