import { useState, useEffect } from 'react';

import { gql } from '@apollo/client';
import { useQuery, useMutation } from '@apollo/client/react';
import { Badge, Button, Dialog, IconButton, Input, Label } from '@ci/shadcn';
import { Eye, EyeOff, Save, Trash } from '@ci/shadcn/icons';
import { useTranslation } from 'react-i18next';

import { GET_PROVIDERS, type ProvidersQueryData } from '@/queries';

import { SettingsCard, SettingsRow, SettingsSection } from '../kit';

export interface ProviderKey {
  readonly id: string;
  readonly clientId: string;
  /** The secret is write-only: the API never returns it, only whether one is stored and its last characters. */
  readonly hasClientSecret: boolean;
  readonly clientSecretHint: string | null;
  readonly providerId: string;
  readonly userId: string;
}

const CREATE_PROVIDER_KEY = gql(`
  mutation CreateProviderKey($input: CreateProviderKeyInput!) {
    createProviderKey(input: $input) {
      id
      providerId
      clientId
      hasClientSecret
      clientSecretHint
      userId
    }
  }
`);

const UPDATE_PROVIDER_KEY = gql(`
  mutation UpdateProviderKey($id: ID!, $input: UpdateProviderKeyInput!) {
    updateProviderKey(id: $id, input: $input) {
      id
      clientId
      hasClientSecret
      clientSecretHint
    }
  }
`);

const DELETE_PROVIDER_KEY = gql(`
  mutation DeleteProviderKey($id: ID!) {
    deleteProviderKey(id: $id)
  }
`);

interface CreateProviderKeyData {
  createProviderKey: {
    id: string;
    providerId: string;
    clientId: string;
    hasClientSecret: boolean;
    clientSecretHint: string | null;
    userId: string;
  };
}

interface CreateProviderKeyVariables {
  input: { providerId: string; clientId: string; clientSecret: string };
}

interface UpdateProviderKeyData {
  updateProviderKey: {
    id: string;
    clientId: string;
    hasClientSecret: boolean;
    clientSecretHint: string | null;
  } | null;
}

interface UpdateProviderKeyVariables {
  id: string;
  input: { clientId: string; clientSecret?: string };
}

interface DeleteProviderKeyData {
  deleteProviderKey: boolean;
}

interface DeleteProviderKeyVariables {
  id: string;
}

type OAuthProvider =
  'google' | 'microsoft' | 'facebook' | 'spotify' | 'github' | 'reddit' | 'slack' | 'dropbox';

/** Listed in this order, under these names. */
const PROVIDER_LABELS: Record<OAuthProvider, string> = {
  facebook: 'Facebook',
  github: 'GitHub',
  google: 'Google',
  microsoft: 'Microsoft',
  reddit: 'Reddit',
  slack: 'Slack',
  dropbox: 'Dropbox',
  spotify: 'Spotify',
};

interface ProviderFields {
  providerKeyId?: string;
  clientId: string;
  /** What the user has typed. Blank on an existing key means "keep the stored secret". */
  clientSecret: string;
  hasClientSecret: boolean;
  clientSecretHint: string | null;
}

interface OAuthState {
  oauth: Record<string, ProviderFields>;
}

const EMPTY_FIELDS: ProviderFields = {
  clientId: '',
  clientSecret: '',
  hasClientSecret: false,
  clientSecretHint: null,
};

/** Trailing characters shown in the secret field's placeholder once a secret is stored. */
function storedSecretPlaceholder(hint: string | null): string {
  return `••••••••${hint ?? ''}`;
}

export function OAuthSection() {
  const { t } = useTranslation();

  const [settings, setSettings] = useState<OAuthState>({
    oauth: {
      google: { ...EMPTY_FIELDS },
      microsoft: { ...EMPTY_FIELDS },
      facebook: { ...EMPTY_FIELDS },
      spotify: { ...EMPTY_FIELDS },
      github: { ...EMPTY_FIELDS },
      reddit: { ...EMPTY_FIELDS },
      slack: { ...EMPTY_FIELDS },
      dropbox: { ...EMPTY_FIELDS },
    },
  });

  const [showKeys, setShowKeys] = useState<Record<string, boolean>>({
    googleClientId: false,
    googleClientSecret: false,
    microsoftClientId: false,
    microsoftClientSecret: false,
    facebookClientId: false,
    facebookClientSecret: false,
    spotifyClientId: false,
    spotifyClientSecret: false,
    githubClientId: false,
    githubClientSecret: false,
    redditClientId: false,
    redditClientSecret: false,
    slackClientId: false,
    slackClientSecret: false,
    dropboxClientId: false,
    dropboxClientSecret: false,
  });

  const [originalValues, setOriginalValues] = useState<Record<string, { clientId: string }>>({
    google: { clientId: '' },
    microsoft: { clientId: '' },
    facebook: { clientId: '' },
    spotify: { clientId: '' },
    github: { clientId: '' },
    reddit: { clientId: '' },
    slack: { clientId: '' },
    dropbox: { clientId: '' },
  });

  const [validationErrors, setValidationErrors] = useState<
    Record<string, { clientId?: string; clientSecret?: string }>
  >({
    google: {},
    microsoft: {},
    facebook: {},
    spotify: {},
    github: {},
    reddit: {},
    slack: {},
    dropbox: {},
  });

  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [providerToDelete, setProviderToDelete] = useState<OAuthProvider | null>(null);

  const { data: providersData } = useQuery<ProvidersQueryData>(GET_PROVIDERS);
  const [createProviderKey] = useMutation<CreateProviderKeyData, CreateProviderKeyVariables>(
    CREATE_PROVIDER_KEY,
  );
  const [updateProviderKey] = useMutation<UpdateProviderKeyData, UpdateProviderKeyVariables>(
    UPDATE_PROVIDER_KEY,
  );
  const [deleteProviderKey] = useMutation<DeleteProviderKeyData, DeleteProviderKeyVariables>(
    DELETE_PROVIDER_KEY,
  );

  useEffect(() => {
    if (!providersData) {
      return;
    }

    const providers = providersData.providers.edges.map((edge) => edge.node);

    const newOriginalValues: Record<string, { clientId: string }> = {
      google: { clientId: '' },
      microsoft: { clientId: '' },
      facebook: { clientId: '' },
      spotify: { clientId: '' },
      github: { clientId: '' },
      reddit: { clientId: '' },
      slack: { clientId: '' },
      dropbox: { clientId: '' },
    };

    setSettings((prev) => {
      const newSettings = { ...prev };

      providers.forEach((provider) => {
        const providerName = provider.name?.toLowerCase();
        if (
          providerName &&
          provider.providerKeys &&
          newSettings.oauth[providerName as keyof typeof newSettings.oauth]
        ) {
          newSettings.oauth[providerName as keyof typeof newSettings.oauth] = {
            providerKeyId: provider.providerKeys.id,
            clientId: provider.providerKeys.clientId,
            // Never prefilled: the API does not return the secret.
            clientSecret: '',
            hasClientSecret: provider.providerKeys.hasClientSecret,
            clientSecretHint: provider.providerKeys.clientSecretHint,
          };
          newOriginalValues[providerName] = { clientId: provider.providerKeys.clientId };
        }
      });

      return newSettings;
    });

    setOriginalValues(newOriginalValues);
  }, [providersData]);

  const updateSetting = (key: string, value: string) => {
    // The next state is worked out here, before it is set, so the checks below read the value just typed. Filled in
    // inside a `setSettings` updater, it was only there when React ran the updater, which is often not until the
    // next render: the checks then read the field as it was one keystroke earlier.
    const keys = key.split('.');
    const updatedSettings = { ...settings };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let current: any = updatedSettings;

    for (let i = 0; i < keys.length - 1; i++) {
      current[keys[i]] = { ...current[keys[i]] };
      current = current[keys[i]];
    }

    current[keys[keys.length - 1]] = value;
    setSettings(updatedSettings);

    if (key.startsWith('oauth.')) {
      const parts = key.split('.');
      if (parts.length === 3) {
        const provider = parts[1] as OAuthProvider;
        const { clientId, clientSecret, providerKeyId, hasClientSecret } = updatedSettings.oauth[provider];
        const errors: { clientId?: string; clientSecret?: string } = {};

        const hasClientId = clientId && clientId.trim().length > 0;
        const hasTypedSecret = clientSecret && clientSecret.trim().length > 0;

        if (providerKeyId || hasClientId || hasTypedSecret) {
          if (!hasClientId) {
            errors.clientId = 'Client ID is required';
          }

          // An existing key keeps its stored secret when the field is left blank.
          if (!hasTypedSecret && !(providerKeyId && hasClientSecret)) {
            errors.clientSecret = 'Client Secret is required';
          }
        }

        setValidationErrors((prev) => ({ ...prev, [provider]: errors }));
      }
    }
  };

  const toggleKeyVisibility = (keyName: string) => {
    setShowKeys((prev) => ({ ...prev, [keyName]: !prev[keyName] }));
  };

  const hasProviderChanges = (provider: OAuthProvider): boolean => {
    const current = settings.oauth[provider];
    const original = originalValues[provider];
    const { providerKeyId } = current;

    if (!providerKeyId) {
      return current.clientId?.trim().length > 0 && current.clientSecret?.trim().length > 0;
    }

    // A typed secret is a change; a blank one means "keep what is stored".
    return current.clientId !== original.clientId || current.clientSecret.trim().length > 0;
  };

  const validateOAuthFields = (provider: string): boolean => {
    if (!settings.oauth[provider]) {
      return true;
    }

    const { clientId, clientSecret, providerKeyId, hasClientSecret } = settings.oauth[provider];
    const errors: { clientId?: string; clientSecret?: string } = {};
    let isValid = true;

    const hasClientId = clientId && clientId.trim().length > 0;
    const hasTypedSecret = clientSecret && clientSecret.trim().length > 0;

    if (providerKeyId || hasClientId || hasTypedSecret) {
      if (!hasClientId) {
        errors.clientId = 'Client ID is required';
        isValid = false;
      }

      if (!hasTypedSecret && !(providerKeyId && hasClientSecret)) {
        errors.clientSecret = 'Client Secret is required';
        isValid = false;
      }
    }

    setValidationErrors((prev) => ({ ...prev, [provider]: errors }));

    return isValid;
  };

  const handleSaveOAuthField = async (provider: OAuthProvider) => {
    if (!validateOAuthFields(provider)) {
      return;
    }

    const { providerKeyId, clientId, clientSecret } = settings.oauth[provider];

    try {
      if (!providerKeyId) {
        if (!providersData) {
          return;
        }

        const providers = providersData.providers.edges.map((edge) => edge.node);
        const providerEntity = providers.find((p) => p.name?.toLowerCase() === provider);

        if (!providerEntity) {
          console.error('Provider not found:', provider);

          return;
        }

        const result = await createProviderKey({
          variables: { input: { providerId: providerEntity.id, clientId, clientSecret } },
        });

        const created = result.data?.createProviderKey;

        setSettings((prev) => ({
          ...prev,
          oauth: {
            ...prev.oauth,
            [provider]: {
              ...prev.oauth[provider],
              providerKeyId: created?.id,
              clientSecret: '',
              hasClientSecret: created?.hasClientSecret ?? true,
              clientSecretHint: created?.clientSecretHint ?? null,
            },
          },
        }));
      } else {
        const typedSecret = clientSecret.trim();
        const result = await updateProviderKey({
          variables: {
            id: providerKeyId,
            input: { clientId, ...(typedSecret ? { clientSecret: typedSecret } : {}) },
          },
        });
        const updated = result.data?.updateProviderKey;

        setSettings((prev) => ({
          ...prev,
          oauth: {
            ...prev.oauth,
            [provider]: {
              ...prev.oauth[provider],
              clientSecret: '',
              hasClientSecret: updated?.hasClientSecret ?? prev.oauth[provider].hasClientSecret,
              clientSecretHint: updated?.clientSecretHint ?? prev.oauth[provider].clientSecretHint,
            },
          },
        }));
      }

      setOriginalValues((prev) => ({ ...prev, [provider]: { clientId } }));
      setValidationErrors((prev) => ({ ...prev, [provider]: {} }));
    } catch (error) {
      console.error('Failed to save provider key:', error);
    }
  };

  const handleDeleteOAuthKey = async (provider: OAuthProvider) => {
    const { providerKeyId } = settings.oauth[provider];
    if (!providerKeyId) {
      return;
    }

    try {
      await deleteProviderKey({ variables: { id: providerKeyId } });

      setSettings((prev) => ({
        ...prev,
        oauth: {
          ...prev.oauth,
          [provider]: { ...EMPTY_FIELDS },
        },
      }));
      setOriginalValues((prev) => ({ ...prev, [provider]: { clientId: '' } }));
      setValidationErrors((prev) => ({ ...prev, [provider]: {} }));
      setDeleteModalOpen(false);
      setProviderToDelete(null);
    } catch (error) {
      console.error('Failed to delete provider key:', error);
    }
  };

  const openDeleteModal = (provider: OAuthProvider) => {
    setProviderToDelete(provider);
    setDeleteModalOpen(true);
  };

  const renderProvider = (provider: OAuthProvider, label: string) => {
    const providerData = settings.oauth[provider];
    const errors = validationErrors[provider];

    return (
      <SettingsRow
        key={provider}
        label={label}
        meta={
          // Not beside edits that are still waiting for Save, where "Saved" would read as theirs.
          providerData.providerKeyId && !hasProviderChanges(provider) ? (
            <Badge variant="outline" className="text-xs">
              Saved
            </Badge>
          ) : null
        }
        control={
          providerData.providerKeyId || hasProviderChanges(provider) ? (
            <>
              {providerData.providerKeyId && (
                <IconButton
                  variant="ghost"
                  label={t('SETTINGS_OAUTH_DELETE')}
                  onClick={() => openDeleteModal(provider)}
                  className="text-destructive hover:text-destructive"
                >
                  <Trash />
                </IconButton>
              )}
              {hasProviderChanges(provider) && (
                <Button
                  aria-label={t('SETTINGS_OAUTH_SAVE')}
                  onClick={() => handleSaveOAuthField(provider)}
                  disabled={providerData.providerKeyId != null && !providerData.clientId?.trim()}
                >
                  <Save aria-hidden="true" />
                  Save
                </Button>
              )}
            </>
          ) : null
        }
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid content-start gap-2">
            <Label htmlFor={`${provider}ClientId`} className="text-xs text-muted-foreground">
              Client ID
            </Label>
            <div className="flex gap-2">
              <Input
                id={`${provider}ClientId`}
                type={showKeys[`${provider}ClientId`] ? 'text' : 'password'}
                value={providerData.clientId}
                onChange={(e) => updateSetting(`oauth.${provider}.clientId`, e.target.value)}
                className="flex-1"
              />
              <IconButton
                variant="outline"
                label={
                  showKeys[`${provider}ClientId`]
                    ? t('SETTINGS_OAUTH_HIDE_CLIENT_ID')
                    : t('SETTINGS_OAUTH_SHOW_CLIENT_ID')
                }
                onClick={() => toggleKeyVisibility(`${provider}ClientId`)}
              >
                {showKeys[`${provider}ClientId`] ? <EyeOff /> : <Eye />}
              </IconButton>
            </div>
            {errors.clientId &&
              (providerData.providerKeyId || providerData.clientSecret?.trim().length > 0) && (
                <p className="text-xs text-destructive">{errors.clientId}</p>
              )}
          </div>

          <div className="grid content-start gap-2">
            <Label htmlFor={`${provider}ClientSecret`} className="text-xs text-muted-foreground">
              Client secret
            </Label>
            <div className="flex gap-2">
              <Input
                id={`${provider}ClientSecret`}
                type={showKeys[`${provider}ClientSecret`] ? 'text' : 'password'}
                value={providerData.clientSecret}
                placeholder={
                  providerData.hasClientSecret
                    ? storedSecretPlaceholder(providerData.clientSecretHint)
                    : undefined
                }
                onChange={(e) => updateSetting(`oauth.${provider}.clientSecret`, e.target.value)}
                className="flex-1"
              />
              <IconButton
                variant="outline"
                label={
                  showKeys[`${provider}ClientSecret`]
                    ? t('SETTINGS_OAUTH_HIDE_CLIENT_SECRET')
                    : t('SETTINGS_OAUTH_SHOW_CLIENT_SECRET')
                }
                onClick={() => toggleKeyVisibility(`${provider}ClientSecret`)}
              >
                {showKeys[`${provider}ClientSecret`] ? <EyeOff /> : <Eye />}
              </IconButton>
            </div>
            {providerData.hasClientSecret && !providerData.clientSecret && (
              <p className="text-xs leading-relaxed text-muted-foreground">
                A secret is stored and is never shown. Leave blank to keep it, or enter a new one to replace
                it.
              </p>
            )}
            {errors.clientSecret &&
              (providerData.providerKeyId || providerData.clientId?.trim().length > 0) && (
                <p className="text-xs text-destructive">{errors.clientSecret}</p>
              )}
          </div>
        </div>
      </SettingsRow>
    );
  };

  return (
    <SettingsSection
      title="OAuth credentials"
      description="Use your own OAuth app credentials for connecting to external providers."
    >
      <SettingsCard>
        {(Object.keys(PROVIDER_LABELS) as OAuthProvider[]).map((provider) =>
          renderProvider(provider, PROVIDER_LABELS[provider]),
        )}
      </SettingsCard>

      <Dialog open={deleteModalOpen} onOpenChange={setDeleteModalOpen}>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>Delete OAuth credentials?</Dialog.Title>
            <Dialog.Description>
              Are you sure you want to delete the OAuth credentials for{' '}
              {providerToDelete ? PROVIDER_LABELS[providerToDelete] : 'this provider'}? This cannot be undone.
            </Dialog.Description>
          </Dialog.Header>
          <Dialog.Footer>
            <Button variant="outline" onClick={() => setDeleteModalOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => providerToDelete && handleDeleteOAuthKey(providerToDelete)}
            >
              Delete
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog>
    </SettingsSection>
  );
}
