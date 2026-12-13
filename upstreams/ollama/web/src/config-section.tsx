import { useEffect, useRef } from 'react';
import { Controller, useFormContext, useWatch } from 'react-hook-form';

import { useTranslation } from './translation';
import { isOllamaCloudBaseUrl, type OllamaRecord } from './usage';
import { OllamaUsageCard } from './usage-card';
import { ApiKeySecretField, type UpstreamConfigSectionProps, type UpstreamEditorValues } from '@floway-dev/upstream-web';
import { Input, SwitchSetting } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Field } = fluentComponents;

type OllamaFormValues = UpstreamEditorValues<OllamaRecord['config'], OllamaRecord['state']>;

export function OllamaConfig({ buildPreviewRecord, readOnly, record }: UpstreamConfigSectionProps<OllamaRecord>) {
  const { t } = useTranslation();
  const { control, setValue } = useFormContext<OllamaFormValues>();
  const values = useWatch<UpstreamEditorValues>() as UpstreamEditorValues;
  const config = values.config as OllamaRecord['config'];

  // Typing the cloud endpoint answers the usage option for the operator. The
  // answer follows edits to the base URL rather than the rendered value, so
  // opening a saved upstream never overrides what it stored — and once the
  // operator works the switch themselves, it is theirs and the URL stops
  // moving it.
  const chosenByOperator = useRef(false);
  const lastBaseUrl = useRef(config.baseUrl);
  useEffect(() => {
    const previous = lastBaseUrl.current;
    lastBaseUrl.current = config.baseUrl;
    if (chosenByOperator.current || config.baseUrl === previous) return;
    const suggested = isOllamaCloudBaseUrl(config.baseUrl);
    if (config.cloudUsage !== suggested) setValue('config.cloudUsage', suggested, { shouldDirty: true });
  }, [config.baseUrl, config.cloudUsage, setValue]);

  // The card reads an account, so it needs both halves: the option, and a key
  // to authenticate with. The field carries the stored key, so the edited value
  // is the only answer.
  const keySet = Boolean(config.apiKey);
  return <div className="grid gap-4">
    <Field label={t('upstreamWeb.editor.fields.baseUrl')}>
      <Controller control={control} name="config.baseUrl" render={({ field }) => <Input className="font-mono" name={field.name} onBlur={field.onBlur} onChange={(_, data) => field.onChange(data.value)} placeholder="https://ollama.com" readOnly={readOnly} ref={field.ref} value={field.value} />} />
    </Field>
    <ApiKeySecretField readOnly={readOnly} />
    <Controller control={control} name="config.cloudUsage" render={({ field }) => (
      <SwitchSetting
        checked={field.value === true}
        description={t('upstreamVendors.ollama.editor.cloudUsageHint')}
        disabled={readOnly}
        label={t('upstreamVendors.ollama.editor.cloudUsage')}
        onChange={checked => {
          chosenByOperator.current = true;
          field.onChange(checked);
        }}
      />
    )} />
    {config.cloudUsage === true && keySet && <OllamaUsageCard readOnly={readOnly} record={record} probeRecord={buildPreviewRecord(values)} />}
  </div>;
}
