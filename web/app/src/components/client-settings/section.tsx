import { useState } from 'react';

import type { ApiResult } from '../../api/client';
import { useTranslation } from '../../i18n/translation';
import { ClientSettingsCards } from './cards';
import type { CodexModelsPreview } from './codex-auto-approval-card';
import {
  areClientSettingsOverridesEqual,
  hasInvalidClientSettingsDraft,
  toClientSettingsOverrides,
  type ClientSettingsDraft,
} from './draft';
import type {
  ClientSettingsOverrideScope,
  ClientSettingsOverrides,
  ResolvedClientSettings,
} from '@floway-dev/gateway-contracts';
import { OutcomeMessageBar, useOutcomeToasts } from '@floway-dev/web-ui';
import { Button } from '@floway-dev/web-winui';

export function ClientSettingsSection({
  codexPreview,
  initialSettings,
  onSave,
  parent,
  scope,
}: {
  codexPreview?: CodexModelsPreview | undefined;
  initialSettings: ClientSettingsOverrides;
  onSave: (settings: ClientSettingsOverrides) => Promise<ApiResult<ClientSettingsOverrides>>;
  parent: ResolvedClientSettings;
  scope: Exclude<ClientSettingsOverrideScope, 'key'>;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const [prevInitial, setPrevInitial] = useState(initialSettings);
  const [saved, setSaved] = useState<ClientSettingsOverrides>(initialSettings);
  const [draft, setDraft] = useState<ClientSettingsDraft>(initialSettings);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (initialSettings !== prevInitial) {
    setPrevInitial(initialSettings);
    setSaved(initialSettings);
    setDraft(initialSettings);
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
    setDraft(result.data);
    toasts.succeed(t('settings.client.saved'));
  };

  return (
    <div aria-label={t(`settings.client.titles.${scope}`)} className="grid gap-1 min-w-0" role="region">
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
          {t('ui.save')}
        </Button>
      </div>
    </div>
  );
}
