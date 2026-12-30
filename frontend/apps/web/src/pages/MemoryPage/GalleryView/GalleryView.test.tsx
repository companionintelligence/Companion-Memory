import type { ReactNode } from 'react';

import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';

import { GalleryView } from './GalleryView';

vi.mock('@/components/ChatWithAgent', () => ({
  MemoryChatAbout: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('@/components/entities', () => ({
  EntityGrid: ({ children }: { children: ReactNode }) => children,
  FileGridItem: () => <span>Document</span>,
}));

vi.mock('./MediaTile', () => ({ MediaTile: () => <span>Photo</span> }));

vi.mock('../useEntityService', () => ({
  useEntityService: () => [
    {
      data: [
        {
          __typename: 'FileType',
          id: 'photo',
          galleryContentType: 'image/jpeg',
          galleryPreviewUrl: '/api/files/photo',
        },
        { __typename: 'FileType', id: 'text', galleryContentType: 'text/plain' },
      ],
      hasNextPage: true,
      totalCount: 1146,
    },
    {},
  ],
}));

it('counts media-bearing tiles separately from all loaded and matching rows', () => {
  render(
    <MemoryRouter>
      <GalleryView />
    </MemoryRouter>,
  );

  expect(screen.getByText('Photo')).toBeInTheDocument();
  expect(screen.getByText('Document')).toBeInTheDocument();
  expect(screen.getByText('1 with media · 2 of 1,146 matches loaded')).toBeInTheDocument();
});
