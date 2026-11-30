import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { SettingsPage } from './SettingsPage';

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  useDeviceLayout: () => ({ isMobile: true }),
  usePageTitle: () => undefined,
}));

vi.mock('@/common/feature', () => ({ useFeatures: () => ({ isFeatureEnabled: () => false }) }));
vi.mock('./SettingsSections', () => ({ SettingsSectionBody: () => null }));

function Where() {
  const location = useLocation();

  return <p>{location.pathname + location.search}</p>;
}

describe('SettingsPage on a phone', () => {
  it('keeps the query when it moves to the Self settings, so a callback result survives', () => {
    render(
      <MemoryRouter initialEntries={['/settings/companion-account?registration=added']}>
        <Routes>
          <Route path="/settings/*" element={<SettingsPage />} />
          <Route path="/self/*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByText('/self/settings/companion-account?registration=added')).toBeInTheDocument();
  });
});
