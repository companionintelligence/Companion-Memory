import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ModelSection } from './ModelSection';

const h = vi.hoisted(() => ({ fetchJson: vi.fn(), headers: { Authorization: 'Bearer token' } }));

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  fetchJson: h.fetchJson,
}));

vi.mock('@/hooks', () => ({
  useSessionAuth: () => ({ ready: true, headers: h.headers }),
  useCurrentUser: () => ({ user: { isAdmin: false } }),
  useModel: () => [
    {
      selectedModel: 'a-model',
      chatModelRevision: 0,
      chatModelSaving: false,
      thinkingSupported: true,
      thinkingEnabled: true,
      toolsSupported: true,
      toolsEnabled: true,
      error: null,
    },
    { toggleThinking: vi.fn(), toggleTools: vi.fn(), refetch: vi.fn() },
  ],
}));

vi.mock('@/hooks/useLlmEndpoint', () => ({
  useLlmEndpoint: () => ({
    config: null,
    loading: false,
    saving: false,
    testing: false,
    error: null,
    preflight: null,
    saveEndpoint: vi.fn(),
    checkEndpoint: vi.fn(),
  }),
}));

vi.mock('@/components/ModelSelector', () => ({ ModelSelector: () => null }));
vi.mock('./RecommendedModelCard', () => ({ RecommendedModelCard: () => null }));
vi.mock('./EndpointCheckMessage', () => ({ EndpointCheckMessage: () => null }));

const ENGINE_URL = '/api/personalization/decision-engine';
const NAME = 'Skip marketing and low-scoring messages';

const stored = {
  contrastiveDecisionEnabled: true,
  generativeDecisionEnabled: true,
  scanFilterEnabled: false,
};

/** Answers the screen's reads, and a save with what was sent laid over what was stored. */
function answer(save: (body: string) => unknown = (body) => ({ ...stored, ...JSON.parse(body) })) {
  h.fetchJson.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    if (url === ENGINE_URL) {
      return init?.method === 'POST' ? save(init.body!) : stored;
    }

    return url === '/api/personalization/memory-governance'
      ? { memoryGovernanceEnabled: true, memoryRecencyDecayEnabled: true }
      : { enabled: false };
  });
}

async function renderLoaded() {
  render(<ModelSection />);
  const filter = await screen.findByRole('switch', { name: NAME });
  await waitFor(() => expect(filter).toBeEnabled());

  return filter;
}

beforeEach(() => h.fetchJson.mockReset());

describe('ModelSection scan filter', () => {
  it('shows the filter off while both decision engines are on', async () => {
    answer();
    const filter = await renderLoaded();

    expect(filter).not.toBeChecked();
    expect(screen.getByRole('switch', { name: 'Contrastive fast decisions (System 1)' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Generative LLM decisions (System 2)' })).toBeChecked();
  });

  it('saves only the filter when it is switched on', async () => {
    answer();
    const filter = await renderLoaded();

    fireEvent.click(filter);

    await waitFor(() =>
      expect(h.fetchJson).toHaveBeenCalledWith(
        ENGINE_URL,
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ scanFilterEnabled: true }) }),
      ),
    );
    await waitFor(() => expect(filter).toBeEnabled());
    expect(filter).toBeChecked();
  });

  it('puts the switch back when the save fails', async () => {
    answer(() => {
      throw new Error('offline');
    });
    const filter = await renderLoaded();

    fireEvent.click(filter);

    expect(await screen.findByText('Could not save decision engine setting.')).toBeInTheDocument();
    expect(filter).not.toBeChecked();
  });
});
