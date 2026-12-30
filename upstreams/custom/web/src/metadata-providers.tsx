import { useEffect, useId, useState } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';

import { useTranslation } from './translation';
import {
  resolvePluginLocalizedText,
  type DeclaredServerContribution,
} from '@floway-dev/plugin-contracts';
import type {
  CustomControlPlaneRoutes,
  CustomDashboardUpstreamRecord,
} from '@floway-dev/upstream-custom-control-plane';
import {
  createUpstreamApiClient,
  type UpstreamEditorValues,
} from '@floway-dev/upstream-web';
import { callApi } from '@floway-dev/web-lib';
import {
  Checkbox,
  CHECKBOX_LIST_CLASS,
  OutcomeMessageBar,
  SECTION_STACK_CLASS,
} from '@floway-dev/web-ui';
import { Text } from '@floway-dev/web-winui';

const customApi = createUpstreamApiClient<CustomControlPlaneRoutes>('custom');

type CustomMetadataFormConfig = Omit<CustomDashboardUpstreamRecord['config'], 'metadataProviders'> & {
  metadataProviders: string[];
};

type CustomValues = UpstreamEditorValues<CustomMetadataFormConfig, CustomDashboardUpstreamRecord['state']>;

function CustomMetadataProvidersFieldContent({
  readOnly,
  selectedIds,
  selectedOnly,
}: {
  readOnly: boolean;
  selectedIds: readonly string[];
  selectedOnly: boolean;
}) {
  const { t, i18n } = useTranslation();
  const labelId = useId();
  const { getValues, setValue } = useFormContext<CustomValues>();

  const [available, setAvailable] = useState<readonly DeclaredServerContribution[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void callApi(() => customApi['metadata-providers'].$get(undefined, { init: { signal: controller.signal } }))
      .then(result => {
        if (controller.signal.aborted) return;
        if (result.error) {
          setLoadError(result.error.message);
          return;
        }
        setAvailable(result.data.providers);
        setLoaded(true);
      });
    return () => controller.abort();
  }, []);

  const availableIds = new Set(available.map(option => option.id));
  const selectedIdSet = new Set(selectedIds);
  const visibleAvailable = selectedOnly
    ? available.filter(option => selectedIdSet.has(option.id))
    : available;
  const orphanedIds = selectedIds.filter(id => !availableIds.has(id));

  if (loadError === null && (!loaded || (visibleAvailable.length === 0 && orphanedIds.length === 0))) {
    return null;
  }

  const resolvedNames = new Map<string, string>();
  const displayNameCounts = new Map<string, number>();
  for (const option of available) {
    const resolved = resolvePluginLocalizedText(option.displayName, i18n.language);
    resolvedNames.set(option.id, resolved);
    displayNameCounts.set(resolved, (displayNameCounts.get(resolved) ?? 0) + 1);
  }

  const toggleProvider = (providerId: string, checked: boolean) => {
    const current = getValues('config.metadataProviders');
    const next = checked
      ? (current.includes(providerId) ? current : [...current, providerId])
      : current.filter(existing => existing !== providerId);
    setValue('config.metadataProviders', next, { shouldDirty: true });
  };

  return (
    <div aria-labelledby={labelId} className={`${SECTION_STACK_CLASS} grid-cols-[minmax(0,1fr)] min-w-0`} role="group">
      <Text className="floway-control-label" id={labelId}>
        {t('upstreamVendors.custom.editor.fields.metadataProviders')}
      </Text>
      {loadError !== null && <OutcomeMessageBar layout="multiline">{loadError}</OutcomeMessageBar>}
      {(visibleAvailable.length > 0 || orphanedIds.length > 0) && (
        <div className={`grid grid-cols-[minmax(0,1fr)] min-w-0 ${CHECKBOX_LIST_CLASS}`}>
          {visibleAvailable.map(option => {
            const displayName = resolvedNames.get(option.id)!;
            const text = displayNameCounts.get(displayName)! > 1
              ? t('upstreamVendors.custom.editor.metadataProvidersDisambiguated', {
                  displayName,
                  id: option.id,
                })
              : displayName;
            return (
              <Checkbox
                key={option.id}
                checked={selectedIdSet.has(option.id)}
                className="max-w-full min-w-0"
                label={{ className: 'min-w-0 [overflow-wrap:anywhere]', children: text }}
                readOnly={readOnly}
                onChange={(_, data) => toggleProvider(option.id, data.checked === true)}
              />
            );
          })}
          {orphanedIds.map(id => (
            <Checkbox
              key={id}
              checked
              className="max-w-full min-w-0"
              label={{
                className: 'min-w-0 [overflow-wrap:anywhere]',
                children: loaded ? t('upstreamVendors.custom.editor.metadataProvidersUnavailable', { id }) : id,
              }}
              readOnly={readOnly}
              onChange={(_, data) => toggleProvider(id, data.checked === true)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function CustomMetadataProvidersField({ readOnly }: { readOnly: boolean }) {
  const { control } = useFormContext<CustomValues>();
  const fetchesCatalog = useWatch({ control, name: 'config.modelsFetch.enabled' });
  const selectedIds = useWatch({ control, name: 'config.metadataProviders' });

  if (!fetchesCatalog && selectedIds.length === 0) {
    return null;
  }

  return (
    <CustomMetadataProvidersFieldContent
      readOnly={readOnly}
      selectedIds={selectedIds}
      selectedOnly={!fetchesCatalog}
    />
  );
}
