import type { MockedResponse } from '@apollo/client/testing';
import { Sheet } from '@ci/shadcn';
import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { CONTENT_FRAGMENT } from '@/components/entities/grid/ContentGridItem';
import { formatEntityTimestamp } from '@/components/EntityFields';
import { makeFragmentData } from '@/graphql';
import { DateTimeFormatOverride } from '@/hooks/useDateTimeFormat';
import { createDateTimeFormatter } from '@/lib/dateTimeFormat';
import { renderWithProviders } from '@/test/renderWithProviders';

import { ContentDetails } from './ContentDetails';
import { GET_CONTENT_DOCUMENT } from './DocumentSearchStatus';
import { EntityDrawerHostProvider } from './drawerHost';

vi.mock('@/hooks/useSessionAuth', () => ({ useSessionAuth: () => ({ ready: true }) }));

vi.mock('@/components/ChatWithAgent', () => ({
  ChatWithAgentMenu: () => null,
}));

vi.mock('@/components/EntityRelationshipCards/EntityRelationshipCards', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/EntityRelationshipCards/EntityRelationshipCards')>();

  return { ...actual, EntityRelationshipCards: () => null };
});

const CONTENT_UUID = '01a04136-0ced-7697-99d9-69badb411863';
const CONTENT_GLOBAL_ID = btoa(`content:${CONTENT_UUID}`);
const host = { setActiveEntity: vi.fn(), refetch: vi.fn() };

function makeEntity(overrides: Record<string, unknown> = {}) {
  return {
    ...makeFragmentData(
      {
        __typename: 'ContentType' as const,
        id: CONTENT_GLOBAL_ID,
        title: 'invoice448421297.pdf',
        text: '',
        contentUrl: null,
        sourceUrl: null,
        sourceType: null,
        sourceSystem: null,
        sourceId: null,
        createdAt: '2026-08-26T12:00:00.000Z',
        mimetype: 'application/pdf',
        mediaUrl: null,
        mediaFilename: null,
        mediaSize: null,
        previewUrl: null,
        player: null,
        unfurl: null,
        ...overrides,
      },
      CONTENT_FRAGMENT,
    ),
    tags: [],
  };
}

const contentRequest = { query: GET_CONTENT_DOCUMENT, variables: { id: CONTENT_GLOBAL_ID } };

function renderDrawer(
  overrides: Record<string, unknown> = {},
  mocks: MockedResponse[] = [{ request: contentRequest, result: { data: { content: null } } }],
) {
  return renderWithProviders(
    <EntityDrawerHostProvider value={host}>
      <Sheet open>
        <ContentDetails entity={makeEntity(overrides) as never} />
      </Sheet>
    </EntityDrawerHostProvider>,
    { mocks },
  );
}

describe('ContentDetails stored files', () => {
  it.each(['image/png', 'video/mp4', 'audio/mpeg'])(
    'does not look up search status for %s',
    async (mimetype) => {
      const queried = vi.fn(() => true);
      renderDrawer({ mimetype, mediaUrl: '/companion/key' }, [
        { request: { query: GET_CONTENT_DOCUMENT, variables: queried }, result: { data: { content: null } } },
      ]);
      await screen.findByRole('heading', { name: 'invoice448421297.pdf' });
      expect(queried).not.toHaveBeenCalled();
    },
  );

  it('opens a stored PDF in a new tab and shows filename, size and source', async () => {
    renderDrawer({
      mediaUrl: '/companion/invoice-key?X-Amz-Signature=sig',
      mediaFilename: 'invoice448421297.pdf',
      mediaSize: 102400,
      sourceSystem: 'gmail',
      sourceType: 'email',
      sourceUrl: 'https://mail.google.com/mail/u/0/#inbox/abc',
    });

    const open = await screen.findByRole('link', { name: 'Open' });
    expect(open).toHaveAttribute('href', '/static/companion/invoice-key?X-Amz-Signature=sig');
    expect(open).toHaveAttribute('target', '_blank');

    expect(screen.getByRole('heading', { name: 'invoice448421297.pdf' })).toBeInTheDocument();
    expect(screen.getByText('Filename')).toBeInTheDocument();
    expect(screen.getByText('100.0 KB')).toBeInTheDocument();
    expect(screen.getByText('Gmail')).toBeInTheDocument();
    expect(screen.getByText('Email')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'https://mail.google.com/mail/u/0/#inbox/abc' })).toHaveAttribute(
      'target',
      '_blank',
    );
    expect(screen.queryByText('Text')).not.toBeInTheDocument();
  });

  it('opens a non-PDF stored file the same way', async () => {
    renderDrawer({
      title: 'notes.docx',
      mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      mediaUrl: '/companion/notes-key',
      mediaFilename: 'notes.docx',
    });

    const open = await screen.findByRole('link', { name: 'Open' });
    expect(open).toHaveAttribute('href', '/static/companion/notes-key');
    expect(open).toHaveAttribute('target', '_blank');
  });

  it('does not offer Open when there are no stored bytes', async () => {
    renderDrawer({ mediaUrl: null, mimetype: 'application/pdf' });

    await screen.findByRole('heading', { name: 'invoice448421297.pdf' });
    expect(screen.queryByRole('link', { name: 'Open' })).not.toBeInTheDocument();
  });

  it('offers Open source when the only URL is an http origin', async () => {
    renderDrawer({
      mediaUrl: null,
      contentUrl: 'https://drive.google.com/file/d/abc',
      mimetype: 'application/pdf',
    });

    const open = await screen.findByRole('link', { name: 'Open source' });
    expect(open).toHaveAttribute('href', 'https://drive.google.com/file/d/abc');
    expect(open).toHaveAttribute('target', '_blank');
  });

  it('does not add an Open control on an inline image that already has EntityMedia', async () => {
    renderDrawer({
      title: 'photo.jpg',
      mimetype: 'image/jpeg',
      mediaUrl: '/companion/photo',
      mediaFilename: 'photo.jpg',
    });

    await screen.findByRole('heading', { name: 'photo.jpg' });
    expect(screen.queryByRole('link', { name: 'Open' })).not.toBeInTheDocument();
  });
});

// `createdAt` is the moment Memory stored the row. For an imported file that is the
// import, so the drawer must not call it "Created": a 2019 photo imported today
// would read as made today. The zone and hour cycle are pinned so the expected
// text does not depend on the machine running the test.
describe('ContentDetails import date', () => {
  const fmt = createDateTimeFormatter({ timeFormat: 'h23', timeZone: 'UTC' });
  const importedAt = '2026-11-23T09:30:00.000Z';

  function renderContent(overrides: Record<string, unknown> = {}) {
    return renderWithProviders(
      <DateTimeFormatOverride formatter={fmt}>
        <EntityDrawerHostProvider value={host}>
          <Sheet open>
            <ContentDetails entity={makeEntity(overrides) as never} />
          </Sheet>
        </EntityDrawerHostProvider>
      </DateTimeFormatOverride>,
    );
  }

  it('labels the row-write time "Imported", not "Created"', async () => {
    renderContent({
      title: 'IMG_0042.jpg',
      mimetype: 'image/jpeg',
      mediaUrl: '/companion/photo',
      mediaFilename: 'IMG_0042.jpg',
      createdAt: importedAt,
    });

    const label = await screen.findByText('Imported');

    expect(label.nextElementSibling?.textContent).toBe(formatEntityTimestamp(importedAt, fmt));
    expect(screen.queryByText('Created')).not.toBeInTheDocument();
  });

  it('shows no Imported row when the row has no createdAt', async () => {
    renderContent({ createdAt: null });

    await screen.findByText('Type');

    expect(screen.queryByText('Imported')).not.toBeInTheDocument();
    expect(screen.queryByText('Created')).not.toBeInTheDocument();
  });
});
