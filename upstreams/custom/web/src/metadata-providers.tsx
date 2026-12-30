import { useEffect, useMemo } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';

import {
  preloadCustomMetadataProviders,
  resetCustomMetadataProvidersStoreForTesting,
  useCustomMetadataProvidersStore,
} from './metadata-providers-store';
import { useTranslation } from './translation';
import { resolvePluginLocalizedText } from '@floway-dev/plugin-contracts';
import type { CustomDashboardUpstreamRecord } from '@floway-dev/upstream-custom-control-plane';
import type { UpstreamEditorValues } from '@floway-dev/upstream-web';
import {
  MultiselectCombobox,
  OutcomeMessageBar,
  StatusBadge,
} from '@floway-dev/web-ui';
import { Field, MessageBar, MessageBarBody } from '@floway-dev/web-winui';

export { preloadCustomMetadataProviders, resetCustomMetadataProvidersStoreForTesting };

type CustomMetadataFormConfig = Omit<CustomDashboardUpstreamRecord['config'], 'metadataProviders'> & {
  metadataProviders: string[];
};

type CustomValues = UpstreamEditorValues<CustomMetadataFormConfig, CustomDashboardUpstreamRecord['state']>;

export function CustomMetadataProvidersField({ readOnly }: { readOnly: boolean }) {
  const { t, i18n } = useTranslation();
  const { control, setValue } = useFormContext<CustomValues>();
  const fetchesCatalog = useWatch({ control, name: 'config.modelsFetch.enabled' });
  const selectedIds = useWatch({ control, name: 'config.metadataProviders' });
  const store = useCustomMetadataProvidersStore();

  // Route `clientLoader`s preload this store before commit; this fallback only
  // hydrates standalone component renders that bypass route preloading.
  useEffect(() => {
    if (store.status !== 'idle') return;
    const controller = new AbortController();
    void preloadCustomMetadataProviders(controller.signal);
    return () => controller.abort();
  }, [store.status]);

  const { comboboxOptions, orphanedIds, unavailableIds } = useMemo(() => {
    const selectedIdSet = new Set(selectedIds);
    const availableIds = new Set(store.providers.map(provider => provider.id));
    const sorted = store.providers
      .map(provider => ({
        value: provider.id,
        label: resolvePluginLocalizedText(provider.name, i18n.language),
      }))
      .toSorted((left, right) =>
        left.label.localeCompare(right.label, i18n.language)
        || left.value.localeCompare(right.value));
    const visibleOptions = fetchesCatalog
      ? sorted
      : sorted.filter(option => selectedIdSet.has(option.value));
    const orphaned = store.status === 'loaded'
      ? selectedIds.filter(id => !availableIds.has(id))
      : [];
    return {
      comboboxOptions: visibleOptions,
      orphanedIds: orphaned,
      unavailableIds: new Set(orphaned),
    };
  }, [fetchesCatalog, i18n.language, selectedIds, store.providers, store.status]);

  const visible = fetchesCatalog
    ? store.providers.length > 0 || selectedIds.length > 0 || store.error !== null
    : selectedIds.length > 0;
  if (!visible) return null;

  const fieldLabel = t('upstreamVendors.custom.editor.fields.metadataProviders');
  return (
    <Field label={fieldLabel}>
      <div className="grid gap-3">
        {(comboboxOptions.length > 0 || selectedIds.length > 0) && (
          <MultiselectCombobox
            ariaLabel={fieldLabel}
            onChange={next => setValue('config.metadataProviders', next, { shouldDirty: true })}
            options={comboboxOptions}
            placeholder={selectedIds.length === 0
              ? t('upstreamVendors.custom.editor.metadataProvidersPlaceholder')
              : t('upstreamVendors.custom.editor.metadataProvidersSelected', { count: selectedIds.length })}
            readOnly={readOnly}
            renderOption={({ value, label }) => (
              <span className="flex items-center justify-between gap-3 min-w-0 w-full">
                <span className="grid min-w-0">
                  <span className="truncate">{label}</span>
                  {label !== value && <span className="font-mono text-fui-fg2 truncate">{value}</span>}
                </span>
                {unavailableIds.has(value) && (
                  <StatusBadge tone="warning">{t('upstreamVendors.custom.editor.metadataProvidersUnavailableBadge')}</StatusBadge>
                )}
              </span>
            )}
            value={selectedIds}
          />
        )}
        {orphanedIds.length > 0 && (
          <MessageBar intent="warning" layout="multiline">
            <MessageBarBody>
              {t('upstreamVendors.custom.editor.metadataProvidersUnavailableWarning', {
                plugins: orphanedIds.join(', '),
              })}
            </MessageBarBody>
          </MessageBar>
        )}
        {store.error !== null && <OutcomeMessageBar>{store.error}</OutcomeMessageBar>}
      </div>
    </Field>
  );
}
