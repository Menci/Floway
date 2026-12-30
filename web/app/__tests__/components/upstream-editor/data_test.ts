import { expect, test } from 'vitest';

import type { UpstreamRecord } from '../../../src/api/types';
import {
  canFetchModelCatalog,
  createBody,
  fetchesRemoteCatalog,
  isPluginConfigReadOnly,
  manualModelsSupported,
  previewRecord,
  updateBody,
  upstreamDefaultNameFor,
  valuesFromRecord,
} from '../../../src/components/upstream-editor/data';
import { i18n } from '../../../src/i18n';
import { upstreamRecord } from '../../api/upstream-fixture';
import { upstreamVendorLocaleNamespace } from '@floway-dev/upstream-web';
import {
  createMockUpstreamWebRegistration,
  withMockUpstreamWebRegistrations,
} from '@floway-dev/upstream-web/testing';

type CustomRecord = Extract<UpstreamRecord, { kind: 'custom' }>;

const record = upstreamRecord('up_custom', {
  kind: 'custom',
  config: {
    baseUrl: 'https://api.example.com',
    apiKey: '',
    endpoints: { openaiResponses: {} },
    ingressHeadersRules: [
      { key: 'x-pass', value: null },
      { key: 'x-empty', value: '' },
      { key: 'x-route', value: 'fast' },
    ],
    modelsFetch: { enabled: false, authStyle: 'bearer' },
    openaiResponsesRetentionSeconds: 0,
    openaiResponsesWebSocket: false,
  },
  manual_models: [],
  state: null,
}) as CustomRecord;

test('Custom editor values add one blank ingress row and never serialize it', () => {
  const values = valuesFromRecord(record);
  const config = values.config as CustomRecord['config'];
  expect(config.ingressHeadersRules).toEqual([
    { key: 'x-pass', value: null },
    { key: 'x-empty', value: '' },
    { key: 'x-route', value: 'fast' },
    { key: '', value: null },
  ]);

  config.ingressHeadersRules[0]!.key = ' X-PASS ';
  const expected = [
    { key: 'x-pass', value: null },
    { key: 'x-empty', value: '' },
    { key: 'x-route', value: 'fast' },
  ];
  expect((createBody(record, values).config as CustomRecord['config']).ingressHeadersRules).toEqual(expected);
  expect((updateBody(record, values, 'full').config as CustomRecord['config']).ingressHeadersRules).toEqual(expected);
  expect(updateBody(record, values, 'models')).toEqual({
    disabled_public_model_ids: values.disabledPublicModelIds,
    manual_models: values.manualModels,
  });
  expect((previewRecord(record, values).config as CustomRecord['config']).ingressHeadersRules).toEqual(expected);
});

test('Kimi Code only allows catalog fetch once persisted and preserves connection settings on save', () => {
  const record = upstreamRecord('', { kind: 'kimi-code', config: { region: 'china', apiKey: '' }, state: null });
  const values = valuesFromRecord(record);
  expect(canFetchModelCatalog(record, values.config)).toBe(false);
  values.config = { region: 'overseas', apiKey: ' sk-kimi-fake-test-key ' };
  expect(canFetchModelCatalog(record, values.config)).toBe(false);
  expect(manualModelsSupported(record)).toBe(false);
  const expected = { region: 'overseas', apiKey: 'sk-kimi-fake-test-key' };
  expect(createBody(record, values).config).toEqual(expected);
  expect(previewRecord(record, values).config).toEqual(expected);
  expect(updateBody(record, values, 'full').config).toEqual(expected);
  expect(canFetchModelCatalog({ ...record, id: 'up_kimi' }, { region: 'china', apiKeySet: true })).toBe(true);
});

test('Custom editor round-trips openaiResponsesRetentionSeconds and rejects invalid values on serialization', () => {
  const customWithRetention = {
    ...record,
    config: { ...record.config, openaiResponsesRetentionSeconds: 86400 },
  };
  const values = valuesFromRecord(customWithRetention);
  expect((values.config as Record<string, unknown>).openaiResponsesRetentionSeconds).toBe(86400);
  const serialized = createBody(customWithRetention, values).config as CustomRecord['config'];
  expect(serialized.openaiResponsesRetentionSeconds).toBe(86400);

  (values.config as Record<string, unknown>).openaiResponsesRetentionSeconds = 'invalid';
  expect(() => createBody(customWithRetention, values)).toThrow(TypeError);
});

test('catalog capabilities derive from the owning web registration catalogMode', () => {
  const registrations = [
    createMockUpstreamWebRegistration('acme-remote', { catalogMode: 'remote' }),
    createMockUpstreamWebRegistration('acme-local', { catalogMode: 'local-manual' }),
    createMockUpstreamWebRegistration('acme-hybrid', { catalogMode: 'hybrid' }),
  ];
  const makeRecord = (kind: string) => ({ ...record, kind }) as unknown as UpstreamRecord;

  withMockUpstreamWebRegistrations(registrations, () => {
    const remote = makeRecord('acme-remote');
    expect(fetchesRemoteCatalog(remote, remote.config)).toBe(true);
    expect(manualModelsSupported(remote)).toBe(false);
    expect(canFetchModelCatalog(remote, remote.config)).toBe(true);

    const local = makeRecord('acme-local');
    expect(fetchesRemoteCatalog(local, local.config)).toBe(false);
    expect(manualModelsSupported(local)).toBe(true);
    expect(canFetchModelCatalog(local, local.config)).toBe(false);

    const hybrid = makeRecord('acme-hybrid');
    expect(fetchesRemoteCatalog(hybrid, hybrid.config)).toBe(true);
    expect(manualModelsSupported(hybrid)).toBe(true);
    expect(canFetchModelCatalog(hybrid, hybrid.config)).toBe(true);
  });
});

test('pluginUnavailable disables manual models, catalog fetch, prepareFormConfig, and config/manual_models writes even when a web registration is loaded', () => {
  const { manual_models: _omitted, ...recordWithoutManualModels } = record;
  const unavailableRecord = {
    ...recordWithoutManualModels,
    config: {},
    state: null,
    pluginUnavailable: true,
  } as unknown as UpstreamRecord;

  expect(isPluginConfigReadOnly(record)).toBe(false);
  expect(isPluginConfigReadOnly(unavailableRecord)).toBe(true);
  expect(manualModelsSupported(unavailableRecord)).toBe(false);
  expect(canFetchModelCatalog(unavailableRecord, unavailableRecord.config)).toBe(false);

  const values = valuesFromRecord(unavailableRecord);
  expect(values.manualModels).toEqual([]);
  expect(values.config).toEqual({});

  const fullBody = updateBody(unavailableRecord, values, 'full') as Record<string, unknown>;
  expect(fullBody).not.toHaveProperty('config');
  expect(fullBody).not.toHaveProperty('manual_models');
  expect(fullBody.name).toBe(values.name);

  const modelsBody = updateBody(unavailableRecord, values, 'models') as Record<string, unknown>;
  expect(modelsBody).not.toHaveProperty('manual_models');
  expect(modelsBody.disabled_public_model_ids).toEqual(values.disabledPublicModelIds);
});

test('upstreamDefaultNameFor resolves built-in defaultNameKey in default namespace and plugin-namespaced keys in vendor namespace with host fallback', () => {
  expect(upstreamDefaultNameFor('custom')).toBe(i18n.t('upstreamVendors.custom.defaultName'));
  expect(upstreamDefaultNameFor('azure')).toBe('Azure AI');

  const pluginKind = 'acme.plugin:cloud';
  const hostFallbackKind = 'acme.plugin:host-fallback';
  const pluginNs = upstreamVendorLocaleNamespace(pluginKind);
  i18n.addResourceBundle('en', pluginNs, { defaultName: 'Acme Cloud Default' }, true, true);

  const registrations = [
    createMockUpstreamWebRegistration(pluginKind, {
      defaultName: 'Fallback Literal',
      defaultNameKey: 'defaultName',
    }),
    createMockUpstreamWebRegistration(hostFallbackKind, {
      defaultName: 'Fallback Literal',
      defaultNameKey: 'upstreamVendors.custom.defaultName',
    }),
  ];

  try {
    withMockUpstreamWebRegistrations(registrations, () => {
      expect(upstreamDefaultNameFor(pluginKind)).toBe('Acme Cloud Default');
      expect(upstreamDefaultNameFor(hostFallbackKind)).toBe(i18n.t('upstreamVendors.custom.defaultName'));
    });
  } finally {
    i18n.removeResourceBundle('en', pluginNs);
  }
});
