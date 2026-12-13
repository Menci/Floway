import { Controller, useFormContext } from 'react-hook-form';

import { useTranslation } from './translation';
import type { AzureDashboardUpstreamRecord } from '@floway-dev/upstream-azure-control-plane';
import { ApiKeySecretField, type UpstreamConfigSectionProps, type UpstreamEditorValues } from '@floway-dev/upstream-web';
import { Input } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Field } = fluentComponents;

type AzureFormValues = UpstreamEditorValues<AzureDashboardUpstreamRecord['config'], AzureDashboardUpstreamRecord['state']>;

export function AzureConfig({ readOnly }: UpstreamConfigSectionProps<AzureDashboardUpstreamRecord>) {
  const { t } = useTranslation();
  const { control } = useFormContext<AzureFormValues>();
  return <div className="grid gap-4">
    <Field label={t('upstreamVendors.azure.editor.endpoint')}>
      <Controller
        control={control}
        name="config.endpoint"
        render={({ field }) => <Input
          className="font-mono"
          name={field.name}
          onBlur={field.onBlur}
          onChange={(_, data) => field.onChange(data.value)}
          placeholder="https://resource.openai.azure.com/openai/v1"
          readOnly={readOnly}
          ref={field.ref}
          value={field.value}
        />}
      />
    </Field>
    <ApiKeySecretField readOnly={readOnly} />
  </div>;
}
