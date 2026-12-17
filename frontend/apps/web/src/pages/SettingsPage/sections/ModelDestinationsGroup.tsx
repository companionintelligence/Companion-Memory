import { useEffect, useState } from 'react';

import { fetchJson } from '@ci/common';
import { Button } from '@ci/shadcn';
import { Link, useLocation } from 'react-router-dom';

import { SettingsGroup, SettingsRow, SettingsStatus } from '../kit';

interface Destinations {
  chat: { origin: string | null; managed: boolean };
  embeddings: {
    source: 'pinned' | 'chat' | 'ollama' | 'unresolved';
    origin: string | null;
    fallbackOrigin: string | null;
    restricted: boolean;
  };
}

/** Reject a malformed response, including a server URL with credentials or a private path. */
function serverOrigin(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  try {
    const url = new URL(value);

    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value ? value : null;
  } catch {
    return null;
  }
}

function Destination({ origin }: { origin?: string | null | undefined }) {
  return <code className="break-all text-foreground">{serverOrigin(origin) ?? 'Destination unknown'}</code>;
}

export function ModelDestinationsGroup({ headers }: { headers: Record<string, string> }) {
  const location = useLocation();
  const [refresh, setRefresh] = useState(0);
  const [routes, setRoutes] = useState<Destinations | null>();

  useEffect(() => {
    let active = true;
    setRoutes(undefined);
    void fetchJson<Destinations>('/api/llm/destinations', { headers, timeout: 10_000 })
      .then((data) => {
        if (active) {
          setRoutes(data?.chat && data.embeddings ? data : null);
        }
      })
      .catch(() => {
        if (active) {
          setRoutes(null);
        }
      });

    return () => {
      active = false;
    };
  }, [headers, refresh]);

  const embed = routes?.embeddings;
  const fallback = serverOrigin(embed?.fallbackOrigin);

  return (
    <SettingsGroup
      title="Where this goes"
      description="These are the first servers the Memory API uses. A gateway such as Companion Hub can forward requests to other machines or a cloud provider. Background jobs may use a different server."
      actions={
        <Button variant="outline" disabled={routes === undefined} onClick={() => setRefresh((n) => n + 1)}>
          Refresh
        </Button>
      }
    >
      {routes === undefined ? (
        <SettingsRow>
          <SettingsStatus role="status" tone="pending">
            Checking model destinations…
          </SettingsStatus>
        </SettingsRow>
      ) : (
        <>
          {routes === null ? (
            <SettingsRow>
              <SettingsStatus role="status" tone="error">
                Could not check model destinations. Verify the settings with your administrator before sharing
                sensitive data.
              </SettingsStatus>
            </SettingsRow>
          ) : null}
          <SettingsRow
            label="Chat"
            hint="Your prompt, relevant memories and supported attachments can go to this server."
          >
            <div className="text-xs">
              <Destination origin={routes?.chat.origin} />
              {routes?.chat.managed ? (
                <span className="ml-2 text-muted-foreground">Set by Hub or the host</span>
              ) : null}
            </div>
          </SettingsRow>
          <SettingsRow
            label="Search and indexing"
            hint="The embedding model can receive search terms and text from your records to find related memories."
          >
            <div className="space-y-1 text-xs">
              {embed?.restricted ? (
                <p>Only an administrator signed in on the web can see this server address.</p>
              ) : (
                <Destination origin={embed?.source === 'unresolved' ? null : embed?.origin} />
              )}
              {embed?.source === 'pinned' ? (
                <p>The host sets this destination separately from chat.</p>
              ) : null}
              {embed?.source === 'unresolved' ? (
                <p>The API has yet to confirm whether the chat server offers the embedding model.</p>
              ) : null}
              {embed?.source === 'ollama' && (fallback || embed.restricted) ? (
                <p>Memory uses the Ollama fallback because the chat server did not list this model.</p>
              ) : null}
              {embed?.source === 'chat' || embed?.source === 'unresolved' ? (
                <p>
                  If the chat server can’t list the model, Memory can use the Ollama fallback
                  {fallback ? (
                    <>
                      {' '}
                      at <Destination origin={fallback} />
                    </>
                  ) : null}
                  .
                </p>
              ) : null}
            </div>
          </SettingsRow>
        </>
      )}
      <SettingsRow
        label="Connected apps and agents"
        hint="A read-only Memory key lets an app retrieve context it may share with its own model provider. Write access lets it save changes. Revoking access cannot recall copies the app already received."
      >
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm underline-offset-2">
          <Link className="underline" to="/settings/model" state={location.state}>
            Model settings
          </Link>
          <Link className="underline" to="/settings/api-keys" state={location.state}>
            Review or revoke keys
          </Link>
          <Link className="underline" to="/settings/data" state={location.state}>
            Export your data
          </Link>
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}
