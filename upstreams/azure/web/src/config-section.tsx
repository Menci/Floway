import type { azureWebEn } from './locales/en';
import type { AzureDashboardUpstreamRecord } from '@floway-dev/upstream-azure-control-plane';
import { ApiKeySecretField, type UpstreamConfigSectionProps } from '@floway-dev/upstream-web';
import { ConfigTextField, createUpstreamTranslation } from '@floway-dev/upstream-web/vendor';

const { useTranslation } = createUpstreamTranslation<'azure', typeof azureWebEn>();

export function AzureConfig({ readOnly }: UpstreamConfigSectionProps<AzureDashboardUpstreamRecord>) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-4">
      <ConfigTextField
        label={t('upstreamVendors.azure.editor.endpoint')}
        name="config.endpoint"
        placeholder="https://resource.openai.azure.com/openai/v1"
        readOnly={readOnly}
      />
      <ApiKeySecretField readOnly={readOnly} />
    </div>
  );
}
