import type { MockedResponse } from '@apollo/client/testing';
import { DeviceLocationError } from '@ci/common';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { gql } from '@/graphql';
import { renderWithProviders } from '@/test/renderWithProviders';

import { CurrentLocationField } from './CurrentLocationField';
import { emptyPlaceDraft, type PlaceDraft } from './placeDraft';

const location = vi.hoisted(() => ({
  getCurrentDeviceLocation: vi.fn(),
  openNativeAppSettings: vi.fn(),
  isIosPlatform: vi.fn(() => true),
}));

vi.mock('@ci/common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ci/common')>();

  return {
    ...actual,
    getCurrentDeviceLocation: location.getCurrentDeviceLocation,
    openNativeAppSettings: location.openNativeAppSettings,
    isIosPlatform: location.isIosPlatform,
  };
});

vi.mock('@/components/Map', () => ({
  Map: Object.assign(
    ({ children }: { children?: React.ReactNode }) => <div data-testid="place-preview-map">{children}</div>,
    { Marker: () => <div data-testid="place-preview-pin" /> },
  ),
}));

const REVERSE_GEOCODE = gql(`
  query ReverseGeocode($latitude: Float!, $longitude: Float!) {
    reverseGeocode(latitude: $latitude, longitude: $longitude) {
      status
      placeName
    }
  }
`);

const FIX = { latitude: 37.7823456, longitude: -122.4076123, accuracy: 8 };

function reverseMock(placeName: string | null, status = 'OK'): MockedResponse {
  return {
    request: {
      query: REVERSE_GEOCODE,
      variables: { latitude: FIX.latitude, longitude: FIX.longitude },
    },
    result: {
      data: {
        reverseGeocode: { __typename: 'ReverseGeocodeResultType', status, placeName },
      },
    },
  };
}

function renderField(
  draft: PlaceDraft = emptyPlaceDraft(),
  mocks: MockedResponse[] = [reverseMock('66 Mint St')],
) {
  const onChange = vi.fn();

  renderWithProviders(<CurrentLocationField value={draft} onChange={onChange} />, { mocks });

  return { onChange };
}

describe('CurrentLocationField', () => {
  it('drops an exact pin and fills the address from reverse geocode', async () => {
    location.getCurrentDeviceLocation.mockResolvedValue(FIX);
    const { onChange } = renderField();

    fireEvent.click(screen.getByRole('button', { name: /use my location/i }));

    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls[0][0]).toMatchObject({
      name: '',
      address: '66 Mint St',
      placeKind: '',
      latitude: '37.7823456',
      longitude: '-122.4076123',
    });
  });

  it('still pins when reverse geocode has no name', async () => {
    location.getCurrentDeviceLocation.mockResolvedValue(FIX);
    const { onChange } = renderField(emptyPlaceDraft(), [reverseMock(null, 'ZERO_RESULTS')]);

    fireEvent.click(screen.getByRole('button', { name: /use my location/i }));

    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls[0][0]).toMatchObject({
      name: 'Current location',
      latitude: '37.7823456',
      longitude: '-122.4076123',
    });
  });

  it('labels typed coordinates without a device accuracy claim', () => {
    renderField({ ...emptyPlaceDraft(), latitude: '1', longitude: '2' });
    expect(screen.getByText('Typed coordinates')).toBeInTheDocument();
    expect(screen.queryByText(/accuracy|Device location/)).not.toBeInTheDocument();
  });

  it('ignores a delayed device answer after edits, even if the fields return to the same text', async () => {
    let answer!: (result: typeof FIX) => void;
    location.getCurrentDeviceLocation.mockReturnValue(
      new Promise<typeof FIX>((resolve) => {
        answer = resolve;
      }),
    );
    const draft = emptyPlaceDraft();
    const onChange = vi.fn();
    const render = (value: PlaceDraft) => <CurrentLocationField value={value} onChange={onChange} />;
    const { rerender } = renderWithProviders(render(draft), { mocks: [reverseMock('First')] });
    fireEvent.click(screen.getByRole('button', { name: /use my location/i }));
    rerender(render({ ...draft, address: 'Typed' }));
    rerender(render(draft));
    await act(async () => answer(FIX));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /use my location/i })).toBeEnabled();
  });

  it('shows iOS Settings when location is denied', async () => {
    location.getCurrentDeviceLocation.mockRejectedValue(
      new DeviceLocationError('Location permission was denied', 'denied'),
    );
    renderField();

    fireEvent.click(screen.getByRole('button', { name: /use my location/i }));

    expect(await screen.findByText(/needs location access/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /open ios settings/i }));
    expect(location.openNativeAppSettings).toHaveBeenCalledTimes(1);
  });
});
