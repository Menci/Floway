import { zodResolver } from '@hookform/resolvers/zod';
import { fireEvent, screen } from '@testing-library/react';
import { FormProvider, useForm, useWatch } from 'react-hook-form';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { customWebRegistration } from '../src';
import { refineCustomIngressHeaderRules } from '../src/ingress-header-rules-validation';
import { customWebEn } from '../src/locales/en';
import { customWebZhHans } from '../src/locales/zh-Hans';
import type { CustomDashboardUpstreamRecord } from '@floway-dev/upstream-custom-control-plane';
import type { UpstreamEditorValues } from '@floway-dev/upstream-web';
import { createUpstreamWebTestRecord, createUpstreamWebTestTranslator } from '@floway-dev/upstream-web/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

type CustomFormValues = UpstreamEditorValues<CustomDashboardUpstreamRecord['config'], CustomDashboardUpstreamRecord['state']>;

const record = (ingressHeadersRules: { key: string; value: string | null }[]): CustomDashboardUpstreamRecord =>
  createUpstreamWebTestRecord<CustomDashboardUpstreamRecord>('up_custom', {
    kind: 'custom',
    config: {
      baseUrl: 'https://api.example.com',
      apiKey: '',
      endpoints: { openaiChatCompletions: {} },
      ingressHeadersRules,
      modelsFetch: { enabled: false, authStyle: 'bearer' },
      openaiResponsesRetentionSeconds: 0,
      openaiResponsesWebSocket: false,
    },
    manual_models: [],
    state: null,
  });

const defaultValuesFor = (upstream: CustomDashboardUpstreamRecord): CustomFormValues => ({
  name: upstream.name,
  enabled: upstream.enabled,
  usageRefreshIntervalMinutes: upstream.usage_refresh_interval_minutes,
  hue: upstream.hue,
  proxyFallbackList: structuredClone(upstream.proxy_fallback_list),
  modelPrefix: upstream.model_prefix ? structuredClone(upstream.model_prefix) : null,
  disabledPublicModelIds: [...upstream.disabled_public_model_ids],
  optionOverrides: structuredClone(upstream.option_overrides),
  config: customWebRegistration.prepareFormConfig(upstream),
  state: structuredClone(upstream.state),
  manualModels: structuredClone(upstream.manual_models),
});

function Harness({ ingressHeadersRules = [], clientProfile }: { ingressHeadersRules?: { key: string; value: string | null }[]; clientProfile?: 'claude-code' }) {
  const upstream = record(ingressHeadersRules);
  if (clientProfile) upstream.config.clientProfile = clientProfile;
  const schema = z.custom<CustomFormValues>().superRefine((values, context) => {
    refineCustomIngressHeaderRules(values.config.ingressHeadersRules, context);
  });
  const form = useForm<CustomFormValues>({
    defaultValues: defaultValuesFor(upstream),
    mode: 'onBlur',
    resolver: zodResolver(schema),
  });
  const config = useWatch({ control: form.control, name: 'config' });
  const ConfigSection = customWebRegistration.ConfigSection;
  return <FormProvider {...form}>
    <ConfigSection
      buildPreviewRecord={() => ({})}
      isPersisted
      onPatch={vi.fn()}
      readOnly={false}
      record={upstream}
    />
    <button onClick={() => void form.handleSubmit(() => {})()}>Save probe</button>
    <output data-testid="rules">{JSON.stringify(config.ingressHeadersRules)}</output>
    <output data-testid="profile">{JSON.stringify(config.clientProfile ?? null)}</output>
  </FormProvider>;
}

const t = createUpstreamWebTestTranslator({ upstreamVendors: { custom: customWebEn } });
const label = (key: 'keyForRow' | 'valueForRow' | 'remove', number: number) =>
  t(`upstreamVendors.custom.editor.headers.${key}`, { number });
const valueOf = (element: HTMLElement) => (element as HTMLInputElement).value;
const placeholderOf = (element: HTMLElement) => (element as HTMLInputElement).placeholder;

describe('Custom ingress header rules', () => {
  it('labels client emulation consistently in English and Chinese', () => {
    expect(customWebEn.editor.fields.clientProfile).toBe('Client to emulate');
    expect(customWebEn.editor.clientProfileNone).toBe('None');
    expect(customWebZhHans.editor.fields.clientProfile).toBe('模拟客户端');
    expect(customWebZhHans.editor.clientProfileNone).toBe('不模拟');
  });

  it('selects the Claude Code profile and warns when Anthropic Messages is absent', () => {
    renderInApp(<Harness />);
    fireEvent.click(screen.getByRole('combobox', { name: customWebEn.editor.fields.clientProfile }));
    fireEvent.click(screen.getByRole('option', { name: customWebEn.editor.clientProfileClaudeCode }));
    expect(screen.getByTestId('profile').textContent).toBe('"claude-code"');
    expect(screen.getByText(customWebEn.editor.clientProfileEndpointWarning)).toBeTruthy();
  });

  it('maps both presets and custom freeform input without confusing a preset-looking literal', () => {
    renderInApp(<Harness ingressHeadersRules={[{ key: 'x-route', value: 'initial' }]} />);
    let behavior = screen.getByLabelText(label('valueForRow', 1));

    fireEvent.click(behavior);
    fireEvent.click(screen.getByRole('option', { name: customWebEn.editor.headers.passthrough }));
    expect(screen.getByTestId('rules').textContent).toContain('"value":null');
    expect(valueOf(behavior)).toBe('');
    expect(placeholderOf(behavior)).toBe(customWebEn.editor.headers.passthrough);
    fireEvent.keyDown(behavior, { key: 'Backspace' });
    expect(screen.getByTestId('rules').textContent).toContain('"value":null');

    behavior = screen.getByLabelText(label('valueForRow', 1));
    fireEvent.click(behavior);
    fireEvent.click(screen.getByRole('option', { name: customWebEn.editor.headers.empty }));
    expect(screen.getByTestId('rules').textContent).toContain('"value":""');
    expect(valueOf(behavior)).toBe('');
    expect(placeholderOf(behavior)).toBe(customWebEn.editor.headers.empty);

    behavior = screen.getByLabelText(label('valueForRow', 1));
    fireEvent.change(behavior, { target: { value: '(empty)' } });
    expect(screen.getByTestId('rules').textContent).toContain('"value":"(empty)"');
  });

  it('distinguishes repeated passthrough, protocol-owned, and transport-owned names', async () => {
    renderInApp(<Harness />);
    const first = screen.getByLabelText(label('keyForRow', 1));
    fireEvent.change(first, { target: { value: 'x-route' } });
    const second = screen.getByLabelText(label('keyForRow', 2));
    fireEvent.change(second, { target: { value: 'X-Route' } });
    fireEvent.blur(second);
    expect(await screen.findByText(customWebEn.editor.headers.validation.duplicatePassthrough)).toBeTruthy();

    fireEvent.change(first, { target: { value: 'Anthropic-Beta' } });
    fireEvent.blur(first);
    expect(await screen.findByText(customWebEn.editor.headers.validation.anthropicMessagesOwned)).toBeTruthy();
    expect(screen.queryByText(customWebEn.editor.headers.validation.duplicatePassthrough)).toBeNull();

    fireEvent.change(first, { target: { value: 'Authorization' } });
    fireEvent.blur(first);
    expect(await screen.findByText(customWebEn.editor.headers.validation.transportOwned)).toBeTruthy();
  });
});
