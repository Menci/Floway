import { useMemo } from 'react';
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
  const { control, formState, setValue } = useFormContext<CustomValues>();
  const fetchesCatalog = useWatch({ control, name: 'config.modelsFetch.enabled' });
  const selectedIds = useWatch({ control, name: 'config.metadataProviders' });
  const store = useCustomMetadataProvidersStore();
  const baselineIds = formState.defaultValues?.config?.metadataProviders;
  const language = i18n.language;

  const { comboboxOptions, orphanedIds, unavailableIds, hasRetainedSelection } = useMemo(() => {
    const retainedIdSet = new Set<string>(selectedIds);
    if (baselineIds !== undefined) {
      for (const id of baselineIds) {
        if (typeof id === 'string') retainedIdSet.add(id);
      }
    }
    const availableIds = new Set(store.providers.map(provider => provider.id));
    const sorted = store.providers
      .map(provider => ({
        value: provider.id,
        label: resolvePluginLocalizedText(provider.name, language),
      }))
      .toSorted((left, right) =>
        left.label.localeCompare(right.label, language)
        || left.value.localeCompare(right.value));
    const visibleOptions = fetchesCatalog
      ? sorted
      : sorted.filter(option => retainedIdSet.has(option.value));
    const orphaned = store.status === 'loaded'
      ? selectedIds.filter(id => !availableIds.has(id))
      : [];
    const unavailable = store.status === 'loaded'
      ? [...retainedIdSet].filter(id => !availableIds.has(id))
      : [];
    return {
      comboboxOptions: visibleOptions,
      orphanedIds: orphaned,
      unavailableIds: new Set(unavailable),
      hasRetainedSelection: retainedIdSet.size > 0,
    };
  }, [baselineIds, fetchesCatalog, language, selectedIds, store.providers, store.status]);

  const showCombobox = comboboxOptions.length > 0 || hasRetainedSelection;
  const visible = fetchesCatalog
    ? showCombobox || store.error !== null
    : hasRetainedSelection;
  if (!visible) return null;

  const fieldLabel = t('upstreamVendors.custom.editor.fields.metadataProviders');
  return (
    <div className="grid gap-3">
      {showCombobox && (
        <Field label={fieldLabel}>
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
        </Field>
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
      {store.error !== null && (
        <OutcomeMessageBar title={showCombobox ? undefined : fieldLabel}>
          {store.error}
        </OutcomeMessageBar>
      )}
    </div>
  );
}
