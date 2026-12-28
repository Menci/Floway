import { AddRegular, ArrowRouting24Regular, ChevronDownRegular, ChevronUpRegular, DeleteRegular, DismissRegular, EyeOffRegular, EyeRegular, GlobeSearch24Regular } from '@fluentui/react-icons';
import type { InferResponseType } from 'hono/client';
import { useCallback, useMemo, useState } from 'react';

import { api, callApi } from '../api/client';
import type { ControlPlaneModel, SearchConfig, UpstreamRecord } from '../api/types';
import jinaIconUrl from '../assets/jina-color.svg';
import microsoftIconUrl from '../assets/microsoft-color.svg';
import tavilyIconUrl from '../assets/tavily-color.svg';
import { SEARCH_BACKEND_LABEL_KEYS } from '../components/search/backend';
import { eligibleSearchUpstreams, servesChatFor } from '../components/search/eligibility';
import { useTranslation } from '../i18n/translation';
import { useUpstreamWebRegistrations } from '../upstreams';
import type { Route } from './+types/dashboard-providers-search';
import { requireDashboardAdmin } from './guards';
import { useDangerTextClass, PageHeader, EmptyStateLine, Dropdown, LISTBOX_POSITIONING, PANEL_STACK_CLASS, TWO_COLUMN_FORM_CLASS, OpenLinkLabel, OutcomeMessageBar, useOutcomeToasts, Panel, SecretInput, SectionHeader, SettingsExpander, SettingsSwitch, StatusBadge, TooltipIconButton } from '@floway-dev/web-ui';
import { Button, Field, Link, Option, Text } from '@floway-dev/web-winui';

type SearchConfigTestResult = InferResponseType<typeof api.api['search-config']['test']['$post'], 200>;

// `null` is a fetch that failed, distinct from a deployment that genuinely has
// no upstream: an empty catalog would report passthrough search as impossible.
interface LoaderData {
  config: SearchConfig;
  upstreams: UpstreamRecord[] | null;
  models: ControlPlaneModel[] | null;
  error: string | null;
}

export async function clientLoader(): Promise<LoaderData> {
  await requireDashboardAdmin();
  const [configResult, upstreamsResult, modelsResult] = await Promise.all([
    callApi(() => api.api['search-config'].$get()),
    callApi(() => api.api.upstreams.$get()),
    callApi(() => api.api.models.$get({ query: { aliases: 'false', include_unlisted: 'true' } })),
  ]);
  if (configResult.error) throw new Error(configResult.error.message);
  return {
    config: configResult.data,
    upstreams: upstreamsResult.data ?? null,
    models: modelsResult.data?.data ?? null,
    error: upstreamsResult.error?.message ?? modelsResult.error?.message ?? null,
  };
}

// Marks keep their owner's colors, unlike the one-tone-per-upstream
// chips: nothing else in the row says who the third party is.
interface BackendOption {
  value: SearchConfig['backend'];
  iconUrl?: string;
  url?: string;
  getApiKey: (config: SearchConfig) => string;
  setApiKey: (config: SearchConfig, key: string) => SearchConfig;
}

const BACKEND_OPTIONS: BackendOption[] = [
  {
    value: 'disabled',
    getApiKey: () => '',
    setApiKey: c => c,
  },
  {
    value: 'tavily',
    iconUrl: tavilyIconUrl,
    url: 'https://app.tavily.com/',
    getApiKey: c => c.tavily.apiKey,
    setApiKey: (c, k) => ({ ...c, tavily: { apiKey: k } }),
  },
  {
    value: 'microsoft-web-iq',
    iconUrl: microsoftIconUrl,
    url: 'https://webiq.microsoft.ai/profiles',
    getApiKey: c => c.microsoftWebIq.apiKey,
    setApiKey: (c, k) => ({ ...c, microsoftWebIq: { apiKey: k } }),
  },
  {
    value: 'jina',
    iconUrl: jinaIconUrl,
    url: 'https://jina.ai/',
    getApiKey: c => c.jina.apiKey,
    setApiKey: (c, k) => ({ ...c, jina: { apiKey: k } }),
  },
];

export default function DashboardProvidersSearch({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const [loadError, setLoadError] = useState(loaderData.error);
  const { models, upstreams } = loaderData;

  return (
    <section className="dashboard-page max-w-[960px]">
      <PageHeader title={t('search.title')} />

      {loadError && (
        <OutcomeMessageBar onDismiss={() => setLoadError(null)}>{loadError}</OutcomeMessageBar>
      )}

      {upstreams === null || models === null
        ? <Panel><EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine></Panel>
        : <SearchSettings config={loaderData.config} models={models} upstreams={upstreams} />}
    </section>
  );
}

function SearchSettings({ config, models, upstreams }: {
  config: SearchConfig;
  models: ControlPlaneModel[];
  upstreams: UpstreamRecord[];
}) {
  const { t } = useTranslation();
  const registrations = useUpstreamWebRegistrations();
  const toasts = useOutcomeToasts();
  const dangerText = useDangerTextClass();
  const [draft, setDraft] = useState<SearchConfig>(config);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [secretVisible, setSecretVisible] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<SearchConfigTestResult | null>(
    null,
  );

  // The gateway may echo back a backend this build does not know. An
  // unrecognized id is named verbatim rather than collapsed onto a familiar one,
  // and its key field stays shut: this build has no field to store that key in,
  // so every keystroke into it would be discarded on save.
  const knownBackendLabel = (backend: string) => {
    const option = BACKEND_OPTIONS.find(candidate => candidate.value === backend);
    return option ? t(SEARCH_BACKEND_LABEL_KEYS[option.value]) : undefined;
  };
  const activeOption = BACKEND_OPTIONS.find(option => option.value === draft.backend);
  const activeBackendLabel = knownBackendLabel(draft.backend)
    ?? t('search.unavailable', { id: draft.backend });
  const eligibleUpstreams = useMemo(
    () => eligibleSearchUpstreams(upstreams, models, registrations),
    [models, registrations, upstreams],
  );
  const { enabled, upstreamId, model, fallbacks = [] } = draft.passthroughOpenAiSearch;
  const targets = [{ upstreamId, model }, ...fallbacks];
  const available = eligibleUpstreams.filter(upstream => !targets.some(target => target.upstreamId === upstream.id));

  const setTargets = ([primary, ...rest]: SearchTarget[]) => {
    setDraft(current => ({
      ...current,
      passthroughOpenAiSearch: { enabled: true, ...primary, ...(rest.length > 0 ? { fallbacks: rest } : {}) },
    }));
  };

  const togglePassthrough = (checked: boolean) => {
    if (checked && fallbacks.length === 0) {
      const selected = eligibleUpstreams.find(upstream => upstream.id === upstreamId) ?? eligibleUpstreams[0];
      setTargets([firstTarget(selected.id, models, model)]);
    } else {
      setDraft(current => ({ ...current, passthroughOpenAiSearch: { ...current.passthroughOpenAiSearch, enabled: checked } }));
    }
  };

  const moveTarget = (index: number, offset: number) => {
    const next = [...targets];
    next.splice(index + offset, 0, ...next.splice(index, 1));
    setTargets(next);
  };

  const handleBackendChange = useCallback(
    (_: unknown, data: { optionValue?: string | undefined }) => {
      if (data.optionValue) {
        setDraft(prev => ({
          ...prev,
          backend: data.optionValue as SearchConfig['backend'],
        }));
        setTestResult(null);
        setTestError(null);
      }
    },
    [],
  );

  const handleApiKeyChange = useCallback(
    (_: unknown, data: { value: string }) => {
      if (!activeOption) throw new Error(`Search backend ${draft.backend} has no API key field in this build`);
      setDraft(prev => activeOption.setApiKey(prev, data.value));
    },
    [activeOption, draft.backend],
  );

  const handleSave = useCallback(async () => {
    setSaving(true);
    setSaveError(null);
    const handle = toasts.start(t('search.toast.save.pending'));
    const result = await callApi(() =>
      api.api['search-config'].$put({ json: draft }));
    setSaving(false);
    if (result.error) {
      handle.settle();
      setSaveError(result.error.message);
      return;
    }
    handle.succeed(t('search.toast.save.success'));
  }, [draft, t, toasts]);

  const handleTest = useCallback(async () => {
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    const result = await callApi(() => api.api['search-config'].test.$post({ json: draft }));
    setTesting(false);
    if (result.error) {
      // A failed probe is a structured test-result body at HTTP 400, and
      // rendering it keeps the upstream error code and the query visible. Every
      // other failure of this route carries a message and nothing to show.
      const raw = result.error.raw;
      if (raw && 'ok' in raw) setTestResult(raw);
      else setTestError(result.error.message);
      return;
    }
    setTestResult(result.data);
  }, [draft]);

  return (
    <>
      <SettingsExpander
        action={<Dropdown
          className="!w-auto flex-none"
          button={{
            children: (
              <BackendOptionLabel
                iconUrl={activeOption?.iconUrl}
                label={activeBackendLabel}
              />
            ),
          }}
          listWidth="content"
          onOptionSelect={handleBackendChange}
          positioning={{ ...LISTBOX_POSITIONING, align: 'end' }}
          selectedOptions={[draft.backend]}
          value={activeBackendLabel}
        >
          {activeOption === undefined && <Option disabled text={draft.backend} value={draft.backend}>
            {activeBackendLabel}
          </Option>}
          {BACKEND_OPTIONS.map(opt => (
            <Option key={opt.value} value={opt.value} text={t(SEARCH_BACKEND_LABEL_KEYS[opt.value])}>
              <BackendOptionLabel iconUrl={opt.iconUrl} label={t(SEARCH_BACKEND_LABEL_KEYS[opt.value])} />
            </Option>
          ))}
        </Dropdown>}
        defaultOpen={draft.backend !== 'disabled'}
        description={t('search.backendHint')}
        header={t('search.backendLabel')}
        icon={<GlobeSearch24Regular />}
        toggledOn={draft.backend !== 'disabled'}
      >
        <div className="grid gap-3">
          <Field label={t('search.apiKeyLabel')}>
            <SecretInput
              contentAfter={<TooltipIconButton
                icon={secretVisible ? <EyeOffRegular /> : <EyeRegular />}
                label={secretVisible ? t('upstreamWeb.editor.actions.hideSecret') : t('upstreamWeb.editor.actions.showSecret')}
                onClick={() => setSecretVisible(value => !value)}
              />}
              disabled={activeOption === undefined || draft.backend === 'disabled'}
              onChange={handleApiKeyChange}
              revealed={secretVisible}
              value={activeOption?.getApiKey(draft) ?? ''}
            />
          </Field>
          {activeOption?.url && (
            <Link href={activeOption.url} target="_blank" rel="noopener noreferrer">
              <OpenLinkLabel>{t('search.getKeyLink')}</OpenLinkLabel>
            </Link>
          )}
        </div>
      </SettingsExpander>

      <SettingsExpander
        action={<SettingsSwitch
          checked={enabled}
          disabled={!enabled && eligibleUpstreams.length === 0}
          label={t('search.passthrough.title')}
          onChange={togglePassthrough}
        />}
        defaultOpen={enabled}
        description={t('search.passthrough.description')}
        header={t('search.passthrough.title')}
        icon={<ArrowRouting24Regular />}
        toggledOn={enabled}
      >
        <div className="grid gap-3">
          {targets.map((target, index) => (
            <div key={target.upstreamId} className="flex items-end gap-2">
              <SearchTargetFields
                disabled={!enabled}
                models={models}
                onChange={value => setTargets(targets.with(index, value))}
                target={target}
                upstreams={eligibleUpstreams.filter(upstream => upstream.id === target.upstreamId || available.includes(upstream))}
              />
              {targets.length > 1 && (
                <div className="flex">
                  <TooltipIconButton
                    disabled={!enabled || index === 0}
                    icon={<ChevronUpRegular />}
                    label={t('search.passthrough.moveUp', { position: String(index + 1) })}
                    onClick={() => moveTarget(index, -1)}
                  />
                  <TooltipIconButton
                    disabled={!enabled || index === targets.length - 1}
                    icon={<ChevronDownRegular />}
                    label={t('search.passthrough.moveDown', { position: String(index + 1) })}
                    onClick={() => moveTarget(index, 1)}
                  />
                  <TooltipIconButton
                    disabled={!enabled}
                    icon={<DeleteRegular />}
                    label={t('search.passthrough.remove', { position: String(index + 1) })}
                    onClick={() => setTargets(targets.filter(item => item !== target))}
                  />
                </div>
              )}
            </div>
          ))}
          {enabled && available.length > 0 && (
            <div>
              <Button icon={<AddRegular />} onClick={() => setTargets([...targets, firstTarget(available[0].id, models)])}>
                {t('search.passthrough.add')}
              </Button>
            </div>
          )}
          {eligibleUpstreams.length === 0 && <Text size={200} className="text-fui-fg3">{t('search.passthrough.empty')}</Text>}
        </div>
      </SettingsExpander>

      <div className="flex flex-col gap-[10px] sm:flex-row sm:items-center">
        <Button
          appearance="primary"
          disabledFocusable={saving}
          onClick={() => void handleSave()}
        >
          {t('search.save')}
        </Button>
        <Button
          disabled={draft.backend === 'disabled'}
          disabledFocusable={testing}
          onClick={() => void handleTest()}
        >
          {t('search.test')}
        </Button>
      </div>

      {saveError && (
        <OutcomeMessageBar onDismiss={() => setSaveError(null)}>{saveError}</OutcomeMessageBar>
      )}
      {testError && (
        <OutcomeMessageBar onDismiss={() => setTestError(null)} title={t('search.testFailed')}>{testError}</OutcomeMessageBar>
      )}

      {testResult && (
        <Panel className={PANEL_STACK_CLASS}>
          <SectionHeader
            actions={<TooltipIconButton
              icon={<DismissRegular />}
              label={t('ui.dismiss')}
              onClick={() => setTestResult(null)}
            />}
            level={2}
            title={t('search.testResults')}
          />

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <StatusBadge tone={testResult.ok ? 'success' : 'danger'}>
              {testResult.ok ? t('search.testBadge.ok') : t('search.testBadge.error')}
            </StatusBadge>
            <Text size={200} className="text-fui-fg3">
              {t('search.testedBackend', {
                backend: knownBackendLabel(testResult.backend) ?? testResult.backend,
              })}
            </Text>
            {testResult.query && <Text size={200} className="text-fui-fg3">
              {t('search.testedQuery', { query: testResult.query })}
            </Text>}
          </div>

          {testResult.ok && testResult.results ? (
            testResult.results.length === 0 ? (
              <Text size={200} className="text-fui-fg3">
                {t('search.testNoResults')}
              </Text>
            ) : (
              <ul className="m-0 p-0 list-none">
                {testResult.results.map(r => (
                  <li
                    key={r.url + r.title}
                    className="grid gap-1 border-0 border-t border-solid border-fui-divider py-3 first:border-t-0"
                  >
                    <div className="flex items-baseline gap-2 flex-wrap">
                      <Link
                        className="font-fui-semibold"
                        href={r.url}
                        rel="noopener noreferrer"
                        target="_blank"
                      >
                        {r.title}
                      </Link>
                      {r.pageAge && (
                        <Text size={100} className="text-fui-fg3">
                          {t('search.pageAge', {
                            age: r.pageAge,
                          })}
                        </Text>
                      )}
                    </div>
                    <Text size={100} className="text-fui-fg3 break-all">
                      {r.url}
                    </Text>
                    <Text size={200} className="text-fui-fg2">
                      {r.previewText}
                    </Text>
                  </li>
                ))}
              </ul>
            )
          ) : !testResult.ok ? (
            <div className="grid gap-1" role="alert">
              <Text className={dangerText} size={300} weight="semibold">
                {testResult.error.code}
              </Text>
              <Text className="text-fui-fg2" size={300}>
                {testResult.error.message}
              </Text>
            </div>
          ) : null}
        </Panel>
      )}
    </>
  );
}

type SearchTarget = Pick<SearchConfig['passthroughOpenAiSearch'], 'upstreamId' | 'model'>;

const firstTarget = (upstreamId: string, models: ControlPlaneModel[], preferredModel?: string): SearchTarget => {
  const candidates = models.filter(candidate => servesChatFor(candidate, upstreamId));
  const model = candidates.find(candidate => candidate.id === preferredModel) ?? candidates[0];
  if (!model) throw new Error(`Search passthrough upstream ${upstreamId} has no chat model`);
  return { upstreamId, model: model.id };
};

function SearchTargetFields({ target, upstreams, models, disabled, onChange }: {
  target: SearchTarget;
  upstreams: UpstreamRecord[];
  models: ControlPlaneModel[];
  disabled: boolean;
  onChange: (target: SearchTarget) => void;
}) {
  const { t } = useTranslation();
  const modelsForSelectedUpstream = models.filter(model => servesChatFor(model, target.upstreamId));
  const selectedUpstream = upstreams.find(upstream => upstream.id === target.upstreamId);
  const selectedModel = modelsForSelectedUpstream.find(model => model.id === target.model);
  const unavailableUpstreamId = target.upstreamId !== '' && !selectedUpstream ? target.upstreamId : null;
  const unavailableModelId = target.model !== '' && !selectedModel ? target.model : null;

  return (
    <div className={`${TWO_COLUMN_FORM_CLASS} min-w-0 flex-1 gap-3`}>
      <Field label={t('search.passthrough.upstream')}>
        <Dropdown
          disabled={disabled}
          onOptionSelect={(_, data) => data.optionValue && onChange(firstTarget(data.optionValue, models))}
          selectedOptions={[target.upstreamId]}
          value={selectedUpstream?.name ?? (unavailableUpstreamId === null ? '' : t('search.unavailable', { id: unavailableUpstreamId }))}
        >
          {unavailableUpstreamId !== null && <Option disabled text={unavailableUpstreamId} value={unavailableUpstreamId}>
            {t('search.unavailable', { id: unavailableUpstreamId })}
          </Option>}
          {upstreams.map(upstream => (
            <Option key={upstream.id} text={upstream.name} value={upstream.id}>
              <DescribedOptionLabel
                description={t(`upstreamVendors.${upstream.kind}.kind.description`, '') || undefined}
                label={upstream.name}
              />
            </Option>
          ))}
        </Dropdown>
      </Field>
      <Field label={t('search.passthrough.model')}>
        <Dropdown
          disabled={disabled || modelsForSelectedUpstream.length === 0}
          onOptionSelect={(_, data) => {
            const model = data.optionValue;
            if (!model) return;
            onChange({ ...target, model });
          }}
          selectedOptions={[target.model]}
          value={selectedModel ? modelLabel(selectedModel) : (unavailableModelId === null ? '' : t('search.unavailable', { id: unavailableModelId }))}
        >
          {unavailableModelId !== null && <Option disabled text={unavailableModelId} value={unavailableModelId}>
            {t('search.unavailable', { id: unavailableModelId })}
          </Option>}
          {modelsForSelectedUpstream.map(model => (
            <Option key={model.id} text={modelLabel(model)} value={model.id}>
              <DescribedOptionLabel
                description={modelLabel(model) === model.id ? undefined : model.id}
                label={modelLabel(model)}
              />
            </Option>
          ))}
        </Dropdown>
      </Field>
    </div>
  );
}

const modelLabel = (model: ControlPlaneModel) => model.display_name ?? model.id;

function DescribedOptionLabel({ description, label }: { description?: string | undefined; label: string }) {
  return (
    <span className="grid gap-0.5 min-w-0">
      <span className="truncate">{label}</span>
      {description && (
        <Text block size={100} className="text-fui-fg3" truncate wrap={false}>
          {description}
        </Text>
      )}
    </span>
  );
}

function BackendOptionLabel({ iconUrl, label }: { iconUrl?: string | undefined; label: string }) {
  return (
    <span className="flex items-center gap-2 min-w-0">
      {iconUrl && <img alt="" className="block h-[16px] w-[16px] flex-none" src={iconUrl} />}
      <span className="truncate">{label}</span>
    </span>
  );
}
