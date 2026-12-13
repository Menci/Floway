import { Controller, useFormContext, useWatch } from 'react-hook-form';

import type { KimiCodeRecord } from './account';
import { useTranslation } from './translation';
import { KimiCodeUsageCard } from './usage-card';
import { ApiKeySecretField, type UpstreamConfigSectionProps, type UpstreamEditorValues } from '@floway-dev/upstream-web';
import { ChoiceGroup } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

type KimiCodeFormValues = UpstreamEditorValues<KimiCodeRecord['config'], KimiCodeRecord['state']>;

export function KimiCodeConfig({ buildPreviewRecord, readOnly, record }: UpstreamConfigSectionProps<KimiCodeRecord>) {
  const { t } = useTranslation();
  const { control } = useFormContext<KimiCodeFormValues>();
  const values = useWatch<UpstreamEditorValues>() as UpstreamEditorValues;
  const config = values.config as KimiCodeRecord['config'];
  const matchesStoredConnection = config.region === record.config.region && config.apiKey === record.config.apiKey;
  return <div className="grid gap-4">
    <Controller control={control} name="config.region" render={({ field }) => (
      <div className="flex items-center justify-between gap-3">
        <Text>{t('upstreamVendors.kimi-code.editor.region')}</Text>
        <ChoiceGroup
          ariaLabel={t('upstreamVendors.kimi-code.editor.region')}
          items={[
            { value: 'china', label: t('upstreamVendors.kimi-code.editor.regions.china') },
            { value: 'overseas', label: t('upstreamVendors.kimi-code.editor.regions.overseas') },
          ]}
          onChange={field.onChange}
          readOnly={readOnly}
          value={field.value}
        />
      </div>
    )} />
    <ApiKeySecretField readOnly={readOnly} />
    {(readOnly || Boolean(config.apiKey?.trim())) && <KimiCodeUsageCard
      key={`${config.region}:${config.apiKey}`}
      readOnly={readOnly}
      record={readOnly || matchesStoredConnection ? record : { ...record, state: null }}
      probeRecord={buildPreviewRecord(values)}
    />}
  </div>;
}
