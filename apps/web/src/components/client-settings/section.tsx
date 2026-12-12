import { useState } from 'react';

import { ClientSettingsCards } from './cards';
import type { CodexModelsPreviewState } from './codex-preview';
import {
  areClientSettingsOverridesEqual,
  draftFromClientSettings,
  hasInvalidClientSettingsDraft,
  toClientSettingsOverrides,
  type ClientSettingsDraft,
} from './draft';
import type { ApiResult } from '../../api/client';
import { fluentComponents } from '../../fluent';
import { useTranslation } from '../../i18n/translation';
import { OutcomeMessageBar } from '../ui/outcome-message-bar';
import { useOutcomeToasts } from '../ui/outcome-toast';
import type {
  ClientSettingsOverrideScope,
  ClientSettingsOverrides,
  ResolvedClientSettings,
} from '@floway-dev/protocols/browser';

const { Button } = fluentComponents;

// Standalone client-settings section shared by Site Settings (global scope) and
// Account Settings (user scope). Keeps the same single-button save pattern as
// PreferencesSection while validating freeform retention drafts before sending.
export function ClientSettingsSection({
  codexPreview,
  initialSettings,
  onSave,
  parent,
  scope,
}: {
  codexPreview?: CodexModelsPreviewState | undefined;
  initialSettings: ClientSettingsOverrides;
  onSave: (settings: ClientSettingsOverrides) => Promise<ApiResult<ClientSettingsOverrides>>;
  parent: ResolvedClientSettings;
  scope: Exclude<ClientSettingsOverrideScope, 'key'>;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const [prevInitial, setPrevInitial] = useState(initialSettings);
  const [saved, setSaved] = useState<ClientSettingsOverrides>(initialSettings);
  const [draft, setDraft] = useState<ClientSettingsDraft>(() => draftFromClientSettings(initialSettings));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (initialSettings !== prevInitial) {
    setPrevInitial(initialSettings);
    setSaved(initialSettings);
    setDraft(draftFromClientSettings(initialSettings));
  }

  const invalid = hasInvalidClientSettingsDraft(draft);
  const dirty = !invalid && !areClientSettingsOverridesEqual(toClientSettingsOverrides(draft), saved);
  const savedEffectiveRetention = saved.openaiResponsesRetentionSeconds ?? parent.openaiResponsesRetentionSeconds.value;

  const save = async () => {
    if (saving || invalid || !dirty) return;
    setSaving(true);
    setError(null);
    const result = await onSave(toClientSettingsOverrides(draft));
    setSaving(false);
    if (result.error) {
      setError(result.error.message);
      return;
    }
    setSaved(result.data);
    setDraft(draftFromClientSettings(result.data));
    toasts.succeed(t('settings.client.saved'));
  };

  return (
    <>
      <ClientSettingsCards
        codexPreview={codexPreview}
        disabled={saving}
        onChange={setDraft}
        parent={parent}
        savedEffectiveOpenAIResponsesRetentionSeconds={savedEffectiveRetention}
        scope={scope}
        value={draft}
      />

      {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}

      <div className="flex justify-start mt-3">
        <Button appearance="primary" disabledFocusable={saving || invalid} onClick={() => void save()}>
          {t('settings.client.save')}
        </Button>
      </div>
    </>
  );
}
