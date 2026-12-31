import { useCallback, useId, useState } from 'react';

import { api, callApi } from '../../api/client';
import type { ApiKey } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import type { KeySource } from '@floway-dev/gateway-contracts';
import {
  ChoiceGroup,
  DialogShell,
  Input,
  OutcomeMessageBar,
  useDangerTextClass,
  useDiscardGuard,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import { Button, DialogActions, DialogTitle, Text } from '@floway-dev/web-winui';

export function RotateKeyDialog({
  apiKey,
  onOpenChange,
  open,
  onSaved,
}: {
  apiKey: ApiKey;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  onSaved: (key: ApiKey) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const dangerText = useDangerTextClass();
  const toasts = useOutcomeToasts();
  const [keySource, setKeySource] = useState<KeySource>('generate');
  const [customKey, setCustomKey] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { discardConfirmation, requestClose } = useDiscardGuard({
    onClose: close,
    values: { customKey, keySource },
  });
  const snapName = apiKey.name;
  const label = t('apiKeys.form.customKey');
  const trimmedKey = customKey.trim();
  const customKeyError = submitted && keySource === 'custom' && !trimmedKey
    ? t('apiKeys.validation.customKeyRequired')
    : undefined;

  const rotate = async () => {
    // disabledFocusable leaves the submit button submittable while the rotation
    // is in flight, so this guard is what makes a second press inert.
    if (saving) return;
    setSubmitted(true);
    if (keySource === 'custom' && !trimmedKey) return;
    setSaving(true);
    setError(null);
    try {
      const handle = toasts.start(t('apiKeys.toast.rotate.pending', { name: snapName }));
      const result = await callApi(() => api.api.keys[':id'].rotate.$post({
        param: { id: apiKey.id },
        json: keySource === 'custom'
          ? { key_source: 'custom', custom_key: trimmedKey }
          : { key_source: 'generate' },
      }));
      if (result.error) {
        handle.settle();
        setError(result.error.message);
        return;
      }
      onOpenChange(false);
      handle.succeed(t('apiKeys.toast.rotate.success', { name: snapName }));
      await onSaved(result.data);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>{discardConfirmation}<DialogShell
      open={open}
      onOpenChange={(_, data) => { if (!data.open && !saving) requestClose(); }}
      onSubmit={() => void rotate()}
      title={<DialogTitle>{t('apiKeys.rotate.title')}</DialogTitle>}
      actions={
        <DialogActions>
          <Button disabled={saving} onClick={requestClose}>
            {t('ui.cancel')}
          </Button>
          <Button appearance="primary" disabledFocusable={saving} type="submit">
            {t('apiKeys.actions.rotate')}
          </Button>
        </DialogActions>
      }
    >
      <Text size={200} className="text-fui-fg2">
        {t('apiKeys.rotate.message', { name: snapName })}
      </Text>
      <div
        aria-describedby={customKeyError ? errorId : undefined}
        aria-label={label}
        className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3 min-w-0 max-[620px]:grid-cols-1"
        role="group"
      >
        <ChoiceGroup
          ariaLabel={label}
          items={[
            { value: 'generate', label: t('apiKeys.source.generate'), disabled: saving },
            { value: 'custom', label: t('apiKeys.source.custom'), disabled: saving },
          ]}
          onChange={value => setKeySource(value as KeySource)}
          value={keySource}
        />
        <Input
          aria-invalid={Boolean(customKeyError)}
          aria-label={label}
          disabled={saving || keySource !== 'custom'}
          onChange={(_, data) => setCustomKey(data.value)}
          placeholder={t('apiKeys.form.customKeyPlaceholder')}
          value={customKey}
        />
        {customKeyError && (
          <Text
            className={`col-start-2 max-[620px]:col-start-1 ${dangerText}`}
            id={errorId}
            role="alert"
            size={200}
          >
            {customKeyError}
          </Text>
        )}
      </div>
      {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    </DialogShell></>
  );
}
