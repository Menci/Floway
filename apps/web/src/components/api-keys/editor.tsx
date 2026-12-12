import { History24Regular } from '@fluentui/react-icons';
import { zodResolver } from '@hookform/resolvers/zod';
import { useCallback, useMemo, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { RetentionField, parsedRetention, type RetentionValue } from './retention-field';
import { keySourceFields, keyWriteBody, refineKeySource, type KeySource } from './source';
import { KeySourceControl } from './source-field';
import { api, callApi } from '../../api/client';
import type { ApiKey, UpstreamOption } from '../../api/types';
import { fluentComponents } from '../../fluent';
import { type TFunction, useTranslation } from '../../i18n/translation';
import { ClientSettingsCards } from '../client-settings/cards';
import { useScopedCodexModelsPreview, type CodexModelsPreviewState } from '../client-settings/codex-preview';
import {
  draftFromClientSettings,
  hasInvalidClientSettingsDraft,
  toClientSettingsOverrides,
  type ClientSettingsDraft,
} from '../client-settings/draft';
import { DialogShell } from '../ui/dialog-shell';
import { Input } from '../ui/fluent-form-controls';
import { OutcomeMessageBar } from '../ui/outcome-message-bar';
import { useOutcomeToasts } from '../ui/outcome-toast';
import { SectionHeader } from '../ui/section-header';
import { useDiscardGuard } from '../ui/use-discard-guard';
import { UpstreamAccessControl } from '../upstreams/access-control';
import type { ResolvedClientSettings } from '@floway-dev/protocols/browser';

const { Button, DialogActions, DialogTitle, Field } = fluentComponents;

interface KeyFormValues {
  name: string;
  keySource: KeySource;
  customKey: string;
  upstreamOverride: boolean;
  upstreamIds: string[];
  dumpRetention: RetentionValue;
  clientSettings: ClientSettingsDraft;
}

const DUMP_RETENTION_PRESETS = [
  { seconds: 3600 },
  { seconds: 6 * 3600 },
  { seconds: 24 * 3600 },
  { seconds: 7 * 86400 },
] as const;

interface KeyDialogCommonProps {
  codexPreview?: CodexModelsPreviewState | undefined;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  onSaved: (key: ApiKey) => Promise<void>;
  parentClientSettings: ResolvedClientSettings;
  upstreams: UpstreamOption[];
}

type KeyDialogProps = KeyDialogCommonProps & (
  | { mode: 'create'; apiKey?: never }
  | { mode: 'edit'; apiKey: ApiKey }
);

export function KeyDialog(props: KeyDialogProps) {
  const { codexPreview, mode, onOpenChange, onSaved, parentClientSettings, upstreams } = props;
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const isCreate = mode === 'create';
  const apiKey = props.mode === 'edit' ? props.apiKey : null;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const schema = useMemo(
    () =>
      z
        .object({
          name: z.string().trim().min(1, 'apiKeys.validation.nameRequired'),
          ...keySourceFields,
          upstreamOverride: z.boolean(),
          upstreamIds: z.array(z.string()),
          dumpRetention: z.union([z.number(), z.null(), z.literal('invalid')]),
          clientSettings: z.custom<ClientSettingsDraft>(),
        })
        .superRefine((value, ctx) => {
          // Rotation always re-reads the source; creation is the only other
          // moment a key's own text is set.
          if (isCreate) refineKeySource(value, ctx);
          if (value.dumpRetention === 'invalid') {
            ctx.addIssue({
              code: 'custom',
              message: 'apiKeys.retention.invalid',
              path: ['dumpRetention'],
            });
          }
          if (hasInvalidClientSettingsDraft(value.clientSettings)) {
            ctx.addIssue({
              code: 'custom',
              message: 'apiKeys.retention.invalid',
              path: ['clientSettings'],
            });
          }
        }),
    [isCreate],
  );

  const {
    control,
    handleSubmit,
    setValue,
    formState: { errors },
  } = useForm<KeyFormValues>({
    resolver: zodResolver(schema),
    defaultValues: keyFormDefaults(apiKey),
  });
  const values = useWatch({ control }) as KeyFormValues;
  const scopedCodexPreview = useScopedCodexModelsPreview(
    codexPreview,
    values.upstreamOverride,
    values.upstreamIds,
  );
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { discardConfirmation, requestClose } = useDiscardGuard({ onClose: close, values });
  const retentionWarning = retentionWarningText(
    apiKey?.dump_retention_seconds ?? null,
    values.dumpRetention,
    t,
  );
  const savedEffectiveOpenAIResponsesRetention = apiKey === null
    ? null
    : apiKey.client_settings.openaiResponsesRetentionSeconds ?? parentClientSettings.openaiResponsesRetentionSeconds.value;

  const save = async (values: KeyFormValues) => {
    // The submit button stays focusable while this runs, so refusing here is
    // what makes a second press inert.
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const common = {
        name: values.name.trim(),
        upstream_ids: values.upstreamOverride ? values.upstreamIds : null,
        dump_retention_seconds: parsedRetention(values.dumpRetention),
        client_settings: toClientSettingsOverrides(values.clientSettings),
      };
      const mutationKind = isCreate ? 'create' : 'edit';
      const handle = toasts.start(t(`apiKeys.toast.${mutationKind}.pending`, { name: common.name }));
      const result = props.mode === 'create'
        ? await callApi(() => api.api.keys.$post({
            json: { ...common, ...keyWriteBody(values.keySource, values.customKey) },
          }))
        : await callApi(() => api.api.keys[':id'].$patch({
            param: { id: props.apiKey.id },
            json: common,
          }));
      if (result.error) {
        handle.settle();
        setError(result.error.message);
        return;
      }
      onOpenChange(false);
      handle.succeed(t(`apiKeys.toast.${mutationKind}.success`, { name: common.name }));
      await onSaved(result.data);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>{discardConfirmation}<DialogShell
      width="editor"
      open={props.open}
      onOpenChange={(_, data) => { if (!data.open && !saving) requestClose(); }}
      onSubmit={() => void handleSubmit(save)()}
      title={
        <DialogTitle>
          {isCreate
            ? t('apiKeys.dialog.createTitle')
            : t('apiKeys.dialog.editTitle')}
        </DialogTitle>
      }
      actions={
        <DialogActions>
          <Button disabled={saving} onClick={requestClose}>
            {t('common.cancel')}
          </Button>
          <Button appearance="primary" disabledFocusable={saving} type="submit">
            {isCreate ? t('apiKeys.actions.create') : t('apiKeys.actions.save')}
          </Button>
        </DialogActions>
      }
    >
      <Controller
        control={control}
        name="name"
        render={({ field }) => (
          <Field
            label={t('apiKeys.form.name')}
            validationMessage={errors.name?.message ? t(errors.name.message) : undefined}
            validationState={errors.name ? 'error' : 'none'}
          >
            <Input {...field} disabled={saving} />
          </Field>
        )}
      />

      <UpstreamAccessControl
        available={upstreams}
        disabled={saving}
        ids={values.upstreamIds}
        override={values.upstreamOverride}
        onChange={next => {
          setValue('upstreamOverride', next.override);
          setValue('upstreamIds', next.ids);
        }}
      />

      {isCreate && (
        <KeySourceControl
          customKey={values.customKey}
          disabled={saving}
          error={errors.customKey?.message ? t(errors.customKey.message) : undefined}
          onCustomKeyChange={value => setValue('customKey', value, { shouldValidate: true })}
          onSourceChange={value => setValue('keySource', value, { shouldValidate: true })}
          source={values.keySource}
        />
      )}

      <Controller
        control={control}
        name="dumpRetention"
        render={({ field }) => (
          <>
            <RetentionField
              description={t('apiKeys.form.retentionHint')}
              disabled={saving}
              icon={<History24Regular />}
              label={t('apiKeys.form.retention')}
              offLabel={t('apiKeys.retention.offCapture')}
              offValue={null}
              presets={DUMP_RETENTION_PRESETS}
              value={field.value}
              onChange={field.onChange}
            />
            {retentionWarning !== null && (
              <OutcomeMessageBar intent="warning">{retentionWarning}</OutcomeMessageBar>
            )}
          </>
        )}
      />

      <div className="mt-2">
        <SectionHeader level={4} title={t('settings.client.title')} />
      </div>
      <ClientSettingsCards
        codexPreview={scopedCodexPreview}
        disabled={saving}
        onChange={next => setValue('clientSettings', next, { shouldValidate: true })}
        parent={parentClientSettings}
        savedEffectiveOpenAIResponsesRetentionSeconds={savedEffectiveOpenAIResponsesRetention}
        scope="key"
        value={values.clientSettings}
      />

      {error && (
        <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>
      )}
    </DialogShell></>
  );
}

const keyFormDefaults = (apiKey: ApiKey | null): KeyFormValues => ({
  name: apiKey?.name ?? '',
  keySource: 'generate',
  customKey: '',
  upstreamOverride: apiKey?.upstream_ids !== null && apiKey?.upstream_ids !== undefined,
  upstreamIds: apiKey?.upstream_ids ?? [],
  dumpRetention: apiKey?.dump_retention_seconds ?? null,
  clientSettings: draftFromClientSettings(apiKey?.client_settings ?? {}),
});

const retentionWarningText = (
  previous: number | null,
  next: number | null | 'invalid',
  t: TFunction,
) => {
  if (previous === null || previous === 0 || next === 'invalid') return null;
  if (next === null || next === 0) return t('apiKeys.retention.warningDisable');
  if (next < previous) return t('apiKeys.retention.warningShrink');
  return null;
};
