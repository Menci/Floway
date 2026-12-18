import { ServerRegular } from '@fluentui/react-icons';
import { FormProvider, useForm } from 'react-hook-form';

import { upstreamWebEn } from '../src/locales/en';
import { upstreamWebZhHans } from '../src/locales/zh-Hans';
import {
  registerUpstreamWebRegistrations,
  replaceUpstreamWebRegistrationsForTesting,
  snapshotUpstreamWebRegistryForTesting,
  type AnyUpstreamWebRegistration,
  type UpstreamWebRegistration,
} from '../src/registration';
import { initUpstreamWebRuntime } from '../src/runtime';
import type {
  UpstreamEditorValues,
  UpstreamPatchFn,
  UpstreamTranslator,
  UpstreamWebRecordBase,
} from '../src/types';
import {
  type QuotaDisplay,
  UPSTREAM_OPTION_IDS,
  UPSTREAM_OPTION_SPECS,
  type UpstreamKind,
  type UpstreamOptionDefaults,
  type UpstreamOptionSpec,
} from '@floway-dev/upstream-shared';
import { initTestI18n } from '@floway-dev/web-i18n/testing';
import { installDomTestEnvironment } from '@floway-dev/web-lib/testing';
import { uiEn } from '@floway-dev/web-ui/locales/en';
import { uiZhHans } from '@floway-dev/web-ui/locales/zh-Hans';

const optionDefaults = Object.fromEntries(UPSTREAM_OPTION_IDS.map(id => {
  const spec = UPSTREAM_OPTION_SPECS[id] as UpstreamOptionSpec;
  if (spec.kind === 'boolean') return [id, false];
  if (spec.kind === 'enum') return [id, spec.values[0]];
  if (spec.kind === 'presetOrString') return [id, { preset: spec.presets[0] }];
  if (spec.kind === 'string') return [id, ''];
  return [id, 0];
})) as UpstreamOptionDefaults;

const commonRecordFields = {
  name: 'Upstream',
  enabled: true,
  usage_refresh_interval_minutes: 0,
  sort_order: 1,
  created_at: '',
  updated_at: '',
  option_overrides: {},
  option_defaults: optionDefaults,
  disabled_public_model_ids: [],
  proxy_fallback_list: [],
  model_prefix: null,
  hue: 210,
  modelsCache: { fetchedAt: null, lastError: null, modelCount: null },
} satisfies Omit<UpstreamWebRecordBase, 'id' | 'kind' | 'config' | 'state' | 'manual_models'>;

type CommonFieldKey = keyof typeof commonRecordFields | 'id';

export const createUpstreamWebTestRecord = <TRecord extends UpstreamWebRecordBase>(
  id: string,
  seed: Omit<TRecord, CommonFieldKey> & Partial<TRecord>,
): TRecord => ({
  ...commonRecordFields,
  id,
  ...seed,
}) as unknown as TRecord;

export const createUpstreamWebTestTranslator = (
  resources: Record<string, unknown>,
): UpstreamTranslator => (key, values) => {
  const template = key.split('.').reduce<unknown>(
    (node, part) => (node as Record<string, unknown> | undefined)?.[part],
    resources,
  );
  if (typeof template !== 'string') throw new Error(`Missing i18n key: ${key}`);
  return template.replace(/\{\{(\w+)[^}]*\}\}/g, (_, name: string) => String(values?.[name]));
};

let currentTestQuotaDisplay: QuotaDisplay = 'remaining';

export const setTestQuotaDisplay = (value: QuotaDisplay): void => {
  currentTestQuotaDisplay = value;
};

export const setupUpstreamWebTestEnv = ({
  registration,
  localesEn,
  localesZhHans,
}: {
  registration: AnyUpstreamWebRegistration;
  localesEn: Record<string, unknown>;
  localesZhHans: Record<string, unknown>;
}): void => {
  installDomTestEnvironment();
  initUpstreamWebRuntime({
    fetch: (input, init) => globalThis.fetch(input, init),
    useQuotaDisplay: () => currentTestQuotaDisplay,
  });
  registerUpstreamWebRegistrations([registration]);
  initTestI18n({
    'en': {
      translation: {
        ui: uiEn,
        upstreamWeb: upstreamWebEn,
        upstreamVendors: { [registration.kind]: localesEn },
      },
    },
    'zh-Hans': {
      translation: {
        ui: uiZhHans,
        upstreamWeb: upstreamWebZhHans,
        upstreamVendors: { [registration.kind]: localesZhHans },
      },
    },
  });
};

export const UpstreamConfigSectionHarness = <TRecord extends UpstreamWebRecordBase>({
  registration,
  record,
  onPatch = () => {},
  readOnly = false,
}: {
  registration: UpstreamWebRegistration<TRecord['kind'], TRecord, TRecord['config'], TRecord['state']>;
  record: TRecord;
  onPatch?: UpstreamPatchFn;
  readOnly?: boolean;
}) => {
  const defaultValues: UpstreamEditorValues<TRecord['config'], TRecord['state']> = {
    name: record.name,
    enabled: record.enabled,
    usageRefreshIntervalMinutes: record.usage_refresh_interval_minutes,
    hue: record.hue,
    proxyFallbackList: structuredClone(record.proxy_fallback_list),
    modelPrefix: record.model_prefix ? structuredClone(record.model_prefix) : null,
    disabledPublicModelIds: [...record.disabled_public_model_ids],
    optionOverrides: structuredClone(record.option_overrides),
    config: registration.prepareFormConfig(record),
    state: structuredClone(record.state),
    manualModels: structuredClone(record.manual_models ?? []),
  };
  const form = useForm<UpstreamEditorValues<TRecord['config'], TRecord['state']>>({ defaultValues });
  const ConfigSection = registration.ConfigSection;
  return (
    <FormProvider {...form}>
      <ConfigSection
        buildPreviewRecord={values => ({
          name: values.name,
          kind: record.kind,
          enabled: values.enabled,
          usage_refresh_interval_minutes: values.usageRefreshIntervalMinutes,
          option_overrides: values.optionOverrides,
          disabled_public_model_ids: values.disabledPublicModelIds,
          proxy_fallback_list: values.proxyFallbackList,
          model_prefix: values.modelPrefix,
          hue: values.hue,
          config: registration.normalizeSubmitConfig
            ? registration.normalizeSubmitConfig(values.config as TRecord['config'])
            : values.config,
          state: values.state,
          ...(record.manual_models !== undefined ? { manual_models: values.manualModels } : {}),
        })}
        isPersisted={record.id !== ''}
        onPatch={onPatch}
        readOnly={readOnly}
        record={record}
      />
    </FormProvider>
  );
};

export const createMockUpstreamWebRegistration = <Kind extends UpstreamKind>(
  kind: Kind,
  overrides: Partial<AnyUpstreamWebRegistration> = {},
): AnyUpstreamWebRegistration => ({
  kind,
  catalogMode: 'hybrid',
  defaultName: `Mock ${kind}`,
  displayName: `Mock ${kind}`,
  icon: { kind: 'component', Component: ServerRegular },
  formatSummary: () => `mock:${kind}`,
  cloneForCopy: (source, base) => ({
    ...base,
    kind,
    config: structuredClone(source.config),
    state: null,
  }),
  prepareFormConfig: record => structuredClone(record.config),
  ConfigSection: () => null,
  ...overrides,
});

export const withMockUpstreamWebRegistrations = <T,>(
  registrations: readonly AnyUpstreamWebRegistration[],
  run: () => T,
): T => {
  const previous = snapshotUpstreamWebRegistryForTesting();
  replaceUpstreamWebRegistrationsForTesting(registrations);
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    replaceUpstreamWebRegistrationsForTesting(previous);
  };
  try {
    const result = run();
    if (result instanceof Promise) {
      return result.finally(restore) as T;
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
};
