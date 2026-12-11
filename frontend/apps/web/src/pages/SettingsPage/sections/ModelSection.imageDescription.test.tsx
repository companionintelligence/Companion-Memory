import { render, screen, waitFor } from '@testing-library/react';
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

const IMAGE_URL = '/api/personalization/image-description';
const NAME = 'Describe images';

/** Answers the screen's reads, with `image` for the Describe images setting. */
function answer(image: unknown) {
  h.fetchJson.mockImplementation(async (url: string) => {
    if (url === IMAGE_URL) {
      return image;
    }

    if (url === '/api/personalization/memory-governance') {
      return { memoryGovernanceEnabled: true, memoryRecencyDecayEnabled: true };
    }

    return url === '/api/personalization/decision-engine'
      ? { contrastiveDecisionEnabled: true, generativeDecisionEnabled: true, scanFilterEnabled: false }
      : { enabled: false };
  });
}

async function renderLoaded() {
  render(<ModelSection />);
  const toggle = await screen.findByRole('switch', { name: NAME });
  await waitFor(() => expect(h.fetchJson).toHaveBeenCalledWith(IMAGE_URL, expect.anything()));

  return toggle;
}

beforeEach(() => h.fetchJson.mockReset());

/**
 * With the model server down, the read of this setting answered 500 and the row said "Could not load
 * image-description setting." under a switch that read off. The server now answers with the person's own choice
 * marked `modelUnavailable`. When they never chose, `enabled` is `null`.
 */
describe('ModelSection Describe images with the model server down', () => {
  it('shows the saved choice, says why it cannot change and does not call it a load failure', async () => {
    answer({ enabled: true, modelUnavailable: true });
    const toggle = await renderLoaded();

    await waitFor(() => expect(toggle).toBeChecked());
    expect(toggle).toBeDisabled();
    expect(
      screen.getByText(/The model server can't be reached\. This is your saved choice/),
    ).toBeInTheDocument();
    expect(screen.queryByText('Could not load image-description setting.')).not.toBeInTheDocument();
  });

  it('says it cannot check the model when nothing was chosen', async () => {
    answer({ enabled: null, modelUnavailable: true });
    const toggle = await renderLoaded();

    expect(
      await screen.findByText(/Memory can't check whether your model understands images/),
    ).toBeInTheDocument();
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeDisabled();
  });

  it('works as before while the model server is up', async () => {
    answer({ enabled: true, modelUnavailable: false });
    const toggle = await renderLoaded();

    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toBeChecked();
    expect(screen.queryByText(/The model server can't be reached/)).not.toBeInTheDocument();
  });
});
