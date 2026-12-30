import { act, fireEvent, screen, within } from '@testing-library/react';
import { FormProvider, useForm, useWatch } from 'react-hook-form';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { customWebRegistration } from '../src';
import { customWebEn } from '../src/locales/en';
import {
  preloadCustomMetadataProviders,
  resetCustomMetadataProvidersStoreForTesting,
} from '../src/metadata-providers-store';
import type { PluginLocalizedText } from '@floway-dev/plugin-contracts';
import type { CustomDashboardUpstreamRecord } from '@floway-dev/upstream-custom-control-plane';
import type { UpstreamEditorValues } from '@floway-dev/upstream-web';
import { createUpstreamWebTestRecord } from '@floway-dev/upstream-web/testing';
import { i18n, setLanguage } from '@floway-dev/web-i18n';
import { renderInApp } from '@floway-dev/web-winui/testing';

type CustomFormValues = UpstreamEditorValues<CustomDashboardUpstreamRecord['config'], CustomDashboardUpstreamRecord['state']>;

const makeRecord = (
  metadataProviders?: string[],
  modelsFetchEnabled = true,
): CustomDashboardUpstreamRecord =>
  createUpstreamWebTestRecord<CustomDashboardUpstreamRecord>('up_custom', {
    kind: 'custom',
    config: {
      baseUrl: 'https://api.example.com',
      apiKey: '',
      endpoints: { openaiChatCompletions: {} },
      ingressHeadersRules: [],
      modelsFetch: { enabled: modelsFetchEnabled, authStyle: 'bearer' },
      ...(metadataProviders !== undefined ? { metadataProviders } : {}),
      openaiResponsesRetentionSeconds: 0,
      openaiResponsesWebSocket: false,
    },
    manual_models: [],
    state: null,
  });

function Harness({
  metadataProviders,
  modelsFetchEnabled = true,
  readOnly = false,
}: {
  metadataProviders?: string[];
  modelsFetchEnabled?: boolean;
  readOnly?: boolean;
}) {
  const upstream = makeRecord(metadataProviders, modelsFetchEnabled);
  const form = useForm<CustomFormValues>({
    defaultValues: {
      name: upstream.name,
      enabled: upstream.enabled,
      usageRefreshIntervalMinutes: upstream.usage_refresh_interval_minutes,
      hue: upstream.hue,
      proxyFallbackList: [],
      modelPrefix: null,
      disabledPublicModelIds: [],
      optionOverrides: {},
      config: customWebRegistration.prepareFormConfig(upstream),
      state: null,
      manualModels: [],
    },
  });
  const selected = useWatch({ control: form.control, name: 'config.metadataProviders' });
  const ConfigSection = customWebRegistration.ConfigSection;
  return (
    <FormProvider {...form}>
      <ConfigSection
        buildPreviewRecord={() => ({})}
        isPersisted
        onPatch={vi.fn()}
        readOnly={readOnly}
        record={upstream}
      />
      <output data-testid="selected">{JSON.stringify(selected ?? [])}</output>
      <output data-testid="dirty">{String(form.formState.isDirty)}</output>
    </FormProvider>
  );
}

const mockProvidersFetch = (
  providers: readonly { id: string; name: PluginLocalizedText }[],
) => vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
  Promise.resolve(new Response(JSON.stringify({ providers }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })));

beforeEach(() => {
  resetCustomMetadataProvidersStoreForTesting();
});

afterEach(async () => {
  resetCustomMetadataProvidersStoreForTesting();
  vi.restoreAllMocks();
  if (i18n.language !== 'en') {
    await setLanguage('en');
  }
});

describe('Custom model metadata providers selector', () => {
  it('renders synchronously on first paint from preloaded store without post-mount fetches', async () => {
    const fetchSpy = mockProvidersFetch([
      { id: 'acme.pricing', name: 'Acme Pricing' },
    ]);
    await customWebRegistration.preloadEditor!({});
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    renderInApp(<Harness />);
    const combobox = screen.getByRole<HTMLInputElement>('combobox', {
      name: customWebEn.editor.fields.metadataProviders,
    });
    expect(combobox.placeholder).toBe(customWebEn.editor.metadataProvidersPlaceholder);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('does not fetch on mount when idle and hides the field when preloaded plugins and config are empty', async () => {
    const fetchSpy = mockProvidersFetch([]);
    const { unmount } = renderInApp(<Harness />);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('combobox', { name: customWebEn.editor.fields.metadataProviders })).toBeNull();
    unmount();

    await preloadCustomMetadataProviders();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    renderInApp(<Harness />);
    expect(screen.queryByRole('combobox', { name: customWebEn.editor.fields.metadataProviders })).toBeNull();
  });

  it('ignores already-aborted preload signals without issuing a fetch', async () => {
    const fetchSpy = mockProvidersFetch([{ id: 'acme.pricing', name: 'Acme Pricing' }]);
    const controller = new AbortController();
    controller.abort();
    await preloadCustomMetadataProviders(controller.signal);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('selects plugins in order, shows monospace plugin ID subtitle, and updates reactively across locales', async () => {
    mockProvidersFetch([
      { id: 'acme.pricing', name: { en: 'Acme Pricing', 'zh-Hans': 'Acme 定价' } },
      { id: 'acme.limits', name: { en: 'Context Limits', 'zh-Hans': '上下文限额' } },
      { id: 'raw.id', name: 'raw.id' },
    ]);
    await preloadCustomMetadataProviders();

    renderInApp(<Harness />);
    const combobox = screen.getByRole<HTMLInputElement>('combobox', {
      name: customWebEn.editor.fields.metadataProviders,
    });
    fireEvent.click(combobox);

    const limitsOption = await screen.findByRole('menuitemcheckbox', { name: /Context Limits/ });
    const pricingOption = screen.getByRole('menuitemcheckbox', { name: /Acme Pricing/ });
    const rawIdOption = screen.getByRole('menuitemcheckbox', { name: 'raw.id' });

    expect(within(limitsOption).getByText('acme.limits')).toBeTruthy();
    expect(within(pricingOption).getByText('acme.pricing')).toBeTruthy();
    expect(within(rawIdOption).getAllByText('raw.id')).toHaveLength(1);

    fireEvent.click(limitsOption);
    fireEvent.click(pricingOption);
    expect(screen.getByTestId('selected').textContent).toBe('["acme.limits","acme.pricing"]');
    expect(screen.getByTestId('dirty').textContent).toBe('true');
    expect(combobox.placeholder).toBe('2 selected');

    await act(async () => {
      await setLanguage('zh-Hans');
    });

    expect(screen.getByRole<HTMLInputElement>('combobox', { name: '模型元数据插件' }).placeholder).toBe('已选 2 个');
    expect(screen.getByRole('menuitemcheckbox', { name: /上下文限额/ })).toBeTruthy();
    expect(screen.getByRole('menuitemcheckbox', { name: /Acme 定价/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /上下文限额/ }));
    expect(screen.getByTestId('selected').textContent).toBe('["acme.pricing"]');
    expect(screen.getByRole<HTMLInputElement>('combobox', { name: '模型元数据插件' }).placeholder).toBe('已选 1 个');
  });

  it('flags unavailable saved plugin IDs with warning badge and message bar, honors readOnly, and keeps combobox mounted when removing the last orphaned plugin', async () => {
    mockProvidersFetch([]);
    await preloadCustomMetadataProviders();

    const { unmount } = renderInApp(
      <Harness metadataProviders={['acme.removed']} readOnly />,
    );
    expect(screen.getByText('Unavailable metadata plugins: acme.removed')).toBeTruthy();

    const readOnlyCombo = screen.getByRole<HTMLInputElement>('combobox', {
      name: customWebEn.editor.fields.metadataProviders,
    });
    expect(readOnlyCombo.readOnly).toBe(true);
    fireEvent.click(readOnlyCombo);
    const roUnavailable = await screen.findByRole('menuitemcheckbox', { name: /acme\.removed/ });
    expect(within(roUnavailable).getByText(customWebEn.editor.metadataProvidersUnavailableBadge)).toBeTruthy();
    expect(roUnavailable.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(roUnavailable);
    expect(screen.getByTestId('selected').textContent).toBe('["acme.removed"]');
    unmount();

    renderInApp(<Harness metadataProviders={['acme.removed']} />);
    const editableCombo = screen.getByRole<HTMLInputElement>('combobox', {
      name: customWebEn.editor.fields.metadataProviders,
    });
    fireEvent.click(editableCombo);
    const editableUnavailable = await screen.findByRole('menuitemcheckbox', { name: /acme\.removed/ });
    fireEvent.click(editableUnavailable);
    expect(screen.getByTestId('selected').textContent).toBe('[]');
    expect(screen.queryByText('Unavailable metadata plugins: acme.removed')).toBeNull();
    // Unchecking the last orphaned plugin must not unmount the open combobox mid-click.
    expect(screen.getByRole('combobox', { name: customWebEn.editor.fields.metadataProviders })).toBeTruthy();
    expect(within(screen.getByRole('menuitemcheckbox', { name: /acme\.removed/ })).getByText(
      customWebEn.editor.metadataProvidersUnavailableBadge,
    )).toBeTruthy();
  });

  it('hides the field when modelsFetch is disabled with no saved plugins, and keeps saved options stably labeled and mounted while deselecting', async () => {
    mockProvidersFetch([
      { id: 'acme.pricing', name: 'Acme Pricing' },
      { id: 'acme.limits', name: 'Context Limits' },
      { id: 'beta.unused', name: 'Beta Unused' },
    ]);
    await preloadCustomMetadataProviders();

    const { unmount } = renderInApp(<Harness modelsFetchEnabled={false} />);
    expect(screen.queryByRole('combobox', { name: customWebEn.editor.fields.metadataProviders })).toBeNull();
    unmount();

    renderInApp(<Harness metadataProviders={['acme.pricing', 'acme.limits']} modelsFetchEnabled={false} />);
    const combobox = screen.getByRole<HTMLInputElement>('combobox', {
      name: customWebEn.editor.fields.metadataProviders,
    });
    fireEvent.click(combobox);
    const pricingOption = await screen.findByRole('menuitemcheckbox', { name: /Acme Pricing/ });
    const limitsOption = screen.getByRole('menuitemcheckbox', { name: /Context Limits/ });
    expect(screen.queryByRole('menuitemcheckbox', { name: /Beta Unused/ })).toBeNull();

    // Unchecking a saved plugin preserves its localized label in the open menu.
    fireEvent.click(pricingOption);
    expect(screen.getByTestId('selected').textContent).toBe('["acme.limits"]');
    expect(screen.getByRole('menuitemcheckbox', { name: /Acme Pricing/ })).toBeTruthy();

    // Unchecking the final saved plugin keeps the open combobox mounted until saved.
    fireEvent.click(limitsOption);
    expect(screen.getByTestId('selected').textContent).toBe('[]');
    expect(screen.getByTestId('dirty').textContent).toBe('true');
    expect(screen.getByRole('combobox', { name: customWebEn.editor.fields.metadataProviders })).toBeTruthy();
    expect(screen.getByRole('menuitemcheckbox', { name: /Context Limits/ })).toBeTruthy();
  });

  it('surfaces fetch errors loudly without orphaned field labels or false unavailable warnings', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ error: 'Database offline' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })));
    await preloadCustomMetadataProviders();

    const { unmount } = renderInApp(<Harness />);
    expect(screen.queryByRole('combobox', { name: customWebEn.editor.fields.metadataProviders })).toBeNull();
    expect(screen.queryByText(customWebEn.editor.fields.metadataProviders, { selector: 'label' })).toBeNull();
    expect(screen.getByText(customWebEn.editor.fields.metadataProviders)).toBeTruthy();
    expect(screen.getByText('Database offline')).toBeTruthy();
    unmount();

    renderInApp(<Harness metadataProviders={['acme.pricing']} />);
    expect(screen.getByRole('combobox', { name: customWebEn.editor.fields.metadataProviders })).toBeTruthy();
    expect(screen.getByText('Database offline')).toBeTruthy();
    expect(screen.queryByText(/Unavailable metadata plugins/)).toBeNull();
  });
});
