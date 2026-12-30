import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { UpstreamRecord } from '../../../src/api/types';
import { ModelDetail } from '../../../src/components/upstream-editor/model-detail';
import { i18n } from '../../../src/i18n';
import { upstreamRecord } from '../../api/upstream-fixture';
import type { UpstreamModelConfig } from '@floway-dev/upstream-shared';
import { upstreamVendorLocaleNamespace } from '@floway-dev/upstream-web';
import {
  createMockUpstreamWebRegistration,
  withMockUpstreamWebRegistrations,
} from '@floway-dev/upstream-web/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

const sampleModel: UpstreamModelConfig = {
  upstreamModelId: 'model-1',
  kind: 'generation',
  endpoints: { openaiChatCompletions: {} },
};

const renderModelDetail = (record: UpstreamRecord) => renderInApp(
  <ModelDetail
    onChange={vi.fn()}
    onDelete={vi.fn()}
    onSourceChange={vi.fn()}
    onUpstreamModelIdCommit={vi.fn()}
    readOnly={false}
    record={record}
    revealValidation={false}
    row={{ key: `manual:${sampleModel.upstreamModelId}`, source: 'manual', config: sampleModel, manualIndex: 0, hasAuto: false }}
    section="details"
    upstreamOptions={{}}
  />,
);

afterEach(() => {
  cleanup();
});

describe('ModelDetail upstreamIdField localization', () => {
  it('resolves upstreamIdField labelKey and placeholderKey for built-in and plugin-namespaced kinds', () => {
    const azure = upstreamRecord('up_azure', {
      kind: 'azure',
      config: { endpoint: 'https://example.openai.azure.com', apiKey: '' },
      manual_models: [],
      state: null,
    });
    const azureView = renderModelDetail(azure);
    const azureInput = screen.getByRole<HTMLInputElement>('textbox', {
      name: i18n.t('upstreamVendors.azure.modelsEditor.deployment'),
    });
    expect(azureInput.placeholder).toBe(i18n.t('upstreamVendors.azure.modelsEditor.deploymentPlaceholder'));
    azureView.unmount();

    const pluginKind = 'acme.plugin:custom-id';
    const pluginNs = upstreamVendorLocaleNamespace(pluginKind);
    i18n.addResourceBundle('en', pluginNs, {
      modelsEditor: {
        endpointId: 'Acme endpoint ID',
        endpointPlaceholder: 'acme-endpoint-prod',
      },
    }, true, true);

    const registration = createMockUpstreamWebRegistration(pluginKind, {
      catalogMode: 'local-manual',
      upstreamIdField: {
        labelKey: 'modelsEditor.endpointId',
        placeholderKey: 'modelsEditor.endpointPlaceholder',
      },
    });

    try {
      withMockUpstreamWebRegistrations([registration], () => {
        renderModelDetail({ ...azure, id: 'up_acme', kind: pluginKind } as unknown as UpstreamRecord);
        const pluginInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'Acme endpoint ID' });
        expect(pluginInput.placeholder).toBe('acme-endpoint-prod');
      });
    } finally {
      i18n.removeResourceBundle('en', pluginNs);
    }
  });
});
