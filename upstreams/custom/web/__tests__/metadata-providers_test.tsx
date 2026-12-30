import { fireEvent, screen, waitFor } from '@testing-library/react';
import { FormProvider, useForm, useWatch } from 'react-hook-form';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { customWebRegistration } from '../src';
import { customWebEn } from '../src/locales/en';
import { customWebZhHans } from '../src/locales/zh-Hans';
import type { CustomDashboardUpstreamRecord } from '@floway-dev/upstream-custom-control-plane';
import type { UpstreamEditorValues } from '@floway-dev/upstream-web';
import { createUpstreamWebTestRecord } from '@floway-dev/upstream-web/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

type CustomFormValues = UpstreamEditorValues<CustomDashboardUpstreamRecord['config'], CustomDashboardUpstreamRecord['state']>;

const makeRecord = (metadataProviders?: string[]): CustomDashboardUpstreamRecord =>
  createUpstreamWebTestRecord<CustomDashboardUpstreamRecord>('up_custom', {
    kind: 'custom',
    config: {
      baseUrl: 'https://api.example.com',
      apiKey: '',
      endpoints: { openaiChatCompletions: {} },
      ingressHeadersRules: [],
      modelsFetch: { enabled: true, authStyle: 'bearer' },
      ...(metadataProviders !== undefined ? { metadataProviders } : {}),
      openaiResponsesRetentionSeconds: 0,
      openaiResponsesWebSocket: false,
    },
    manual_models: [],
    state: null,
  });

function Harness({
  metadataProviders,
  readOnly = false,
}: {
  metadataProviders?: string[];
  readOnly?: boolean;
}) {
  const upstream = makeRecord(metadataProviders);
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
  providers: readonly { id: string; displayName: string; pluginId: string }[],
) => vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
  Promise.resolve(new Response(JSON.stringify({ providers }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Custom model metadata providers selector', () => {
  it('keeps en and zh-Hans locale strings present', () => {
    expect(customWebEn.editor.fields.metadataProviders).toBe('Model metadata providers');
    expect(customWebZhHans.editor.fields.metadataProviders).toBe('模型元数据提供者');
    expect(customWebEn.editor.metadataProvidersDisambiguated).toBe('{{displayName}} ({{id}})');
    expect(customWebZhHans.editor.metadataProvidersDisambiguated).toBe('{{displayName}}（{{id}}）');
    expect(customWebEn.editor.metadataProvidersUnavailable).toContain('{{id}}');
    expect(customWebZhHans.editor.metadataProvidersUnavailable).toContain('{{id}}');
  });

  it('renders nothing when no metadata provider plugins are installed and config is empty', async () => {
    const fetchSpy = mockProvidersFetch([]);
    renderInApp(<Harness />);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(customWebEn.editor.fields.metadataProviders)).toBeNull();
  });

  it('toggles available providers in selection order and disambiguates duplicate display names', async () => {
    mockProvidersFetch([
      { id: 'acme.pricing:rates', displayName: 'Pricing Enricher', pluginId: 'acme.pricing' },
      { id: 'beta.pricing:rates', displayName: 'Pricing Enricher', pluginId: 'beta.pricing' },
      { id: 'acme.limits:ctx', displayName: 'Context Limits', pluginId: 'acme.limits' },
    ]);

    renderInApp(<Harness />);
    const limitsCheckbox = await screen.findByRole('checkbox', { name: 'Context Limits' });
    const acmeCheckbox = screen.getByRole('checkbox', { name: 'Pricing Enricher (acme.pricing:rates)' });
    expect(screen.getByRole('checkbox', { name: 'Pricing Enricher (beta.pricing:rates)' })).toBeTruthy();

    fireEvent.click(limitsCheckbox);
    fireEvent.click(acmeCheckbox);
    expect(screen.getByTestId('selected').textContent).toBe('["acme.limits:ctx","acme.pricing:rates"]');
    expect(screen.getByTestId('dirty').textContent).toBe('true');

    fireEvent.click(limitsCheckbox);
    expect(screen.getByTestId('selected').textContent).toBe('["acme.pricing:rates"]');
  });

  it('displays orphaned saved provider IDs so operators can uncheck them and honors readOnly', async () => {
    mockProvidersFetch([
      { id: 'acme.pricing:rates', displayName: 'Acme Pricing', pluginId: 'acme.pricing' },
    ]);

    const { unmount } = renderInApp(
      <Harness metadataProviders={['acme.pricing:rates', 'acme.removed:legacy']} readOnly />,
    );
    const unavailableCheckbox = await screen.findByRole('checkbox', { name: 'acme.removed:legacy (unavailable)' });
    expect((unavailableCheckbox as HTMLInputElement).checked).toBe(true);
    expect(unavailableCheckbox.getAttribute('aria-readonly')).toBe('true');

    // readOnly blocks mutation
    fireEvent.click(unavailableCheckbox);
    expect(screen.getByTestId('selected').textContent).toBe('["acme.pricing:rates","acme.removed:legacy"]');
    unmount();

    renderInApp(<Harness metadataProviders={['acme.pricing:rates', 'acme.removed:legacy']} />);
    const editableUnavailable = await screen.findByRole('checkbox', { name: 'acme.removed:legacy (unavailable)' });
    fireEvent.click(editableUnavailable);
    expect(screen.getByTestId('selected').textContent).toBe('["acme.pricing:rates"]');
    expect(screen.queryByRole('checkbox', { name: 'acme.removed:legacy (unavailable)' })).toBeNull();
  });

  it('surfaces fetch errors loudly instead of silently hiding the section', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ error: 'Database offline' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })));

    renderInApp(<Harness />);
    expect(await screen.findByText('Database offline')).toBeTruthy();
  });
});
