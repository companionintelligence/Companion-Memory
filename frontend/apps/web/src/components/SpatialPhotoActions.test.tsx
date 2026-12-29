import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '@/test/renderWithProviders';

import { SpatialPhotoActions } from './SpatialPhotoActions';

const platform = vi.hoisted(() => ({
  native: false,
  desktop: false,
  open: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@ci/common', async (original) => ({
  ...(await original<typeof import('@ci/common')>()),
  getWebOrigin: () => 'https://memory.example',
  isNativePlatform: () => platform.native,
  isTauriPlatform: () => platform.desktop,
  openExternalUrl: platform.open,
}));

const raw = '01a17686-4703-735d-9dc7-000000000001';
const photo = {
  id: btoa('event:' + raw),
  mediaContentType: 'image/jpeg',
  mediaUrl: '/files/raw?X-Amz-Signature=private',
};
const asset = 'a_1234567890abcdef';
const saved = {
  id: btoa('event:01a17686-4703-735d-9dc7-000000000002'),
  sourceId: asset,
  sourceSystem: 'photo_time_machine',
  eventType: 'spatial.postcard',
  metadata: {
    asset_id: asset,
    share_url: 'https://unknown.example/view/a_other#share=private',
    source_memory_refs: [
      'memory-event:' + photo.id,
      'memory-event:' + photo.id,
      'memory-event:' + btoa('file:' + raw),
      1,
      'memory-event:' + btoa('event:../../settings'),
    ],
  },
};

describe('Spatial photo from a saved event', () => {
  it.each(['image/jpeg', 'video/quicktime', 'video/mp4'])(
    'sends only the paired Memory origin and event ID for %s',
    (mediaContentType) => {
      renderWithProviders(<SpatialPhotoActions event={{ ...photo, mediaContentType }} />);
      expect(screen.getByRole('link', { name: 'Create spatial photo' })).toHaveAttribute(
        'href',
        'https://hub.ci.computer/spatial-photo#memory=https%3A%2F%2Fmemory.example&event=' + raw,
      );
    },
  );

  it('copies a private Portal link from a fresh web profile without copying a guest key', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    vi.stubEnv('VITE_SPATIAL_PORTAL', 'https://portal.lab.ts.net:15843');
    try {
      renderWithProviders(<SpatialPhotoActions event={saved} />);
      fireEvent.click(screen.getByRole('button', { name: 'Copy private link' }));
      expect(writeText).toHaveBeenCalledWith(
        'https://portal.lab.ts.net:15843/spatial-photo#memory=https%3A%2F%2Fmemory.example&asset=' + asset,
      );
      expect(await screen.findByText(/Private link copied/)).toBeVisible();
    } finally {
      vi.unstubAllEnvs();
      if (original) {
        Object.defineProperty(navigator, 'clipboard', original);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });

  it('reopens a saved scene through Portal and links the original once, ignoring untrusted metadata URLs', () => {
    renderWithProviders(<SpatialPhotoActions event={saved} />);
    expect(screen.getByRole('link', { name: 'Open spatial photo' })).toHaveAttribute(
      'href',
      'https://hub.ci.computer/spatial-photo#memory=https%3A%2F%2Fmemory.example&asset=' + asset,
    );
    expect(screen.getByRole('link', { name: 'View original memory' })).toHaveAttribute(
      'href',
      '/events/' + raw,
    );
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  it.each([
    { ...saved, sourceId: 'a_0000000000000000' },
    { ...saved, metadata: null },
    { ...photo, mediaUrl: null },
    { ...photo, mediaContentType: 'audio/mpeg' },
    { ...photo, mediaContentType: 'video/' },
    { ...photo, id: btoa('content:' + raw) },
  ])('omits unavailable and mistyped sources', (event) => {
    renderWithProviders(<SpatialPhotoActions event={event} />);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it.each(['native', 'desktop'] as const)(
    'opens the configured Portal in the system browser on %s',
    (kind) => {
      platform[kind] = true;
      localStorage.setItem('ci.deviceConnect.portalUrl.v2', 'https://portal.example');
      try {
        renderWithProviders(<SpatialPhotoActions event={photo} />);
        fireEvent.click(screen.getByRole('link', { name: 'Create spatial photo' }));
        expect(platform.open).toHaveBeenCalledWith(
          'https://portal.example/spatial-photo#memory=https%3A%2F%2Fmemory.example&event=' + raw,
        );
      } finally {
        platform[kind] = false;
        platform.open.mockClear();
        localStorage.removeItem('ci.deviceConnect.portalUrl.v2');
      }
    },
  );
});
