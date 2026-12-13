import { fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { ProviderConfigHarness } from './upstream-kind-config-harness';
import { i18n } from '../../../src/i18n';
import { upstreamRecord } from '../../api/upstream-fixture';
import { primeDefaultSession } from '../../test-session';
import { renderInApp } from '@floway-dev/web-winui/testing';

beforeEach(() => { primeDefaultSession(); });

const apiKeyLabel = i18n.t('upstreams.editor.fields.apiKey');
const showLabel = i18n.t('upstreams.editor.actions.showSecret');
const hideLabel = i18n.t('upstreams.editor.actions.hideSecret');

const customRecord = (apiKey: string, modelsFetchEnabled = false) => upstreamRecord('up_custom', {
  kind: 'custom',
  config: {
    baseUrl: 'https://api.example.com',
    apiKey,
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
    modelsFetch: { enabled: modelsFetchEnabled, authStyle: 'bearer' },
    openaiResponsesRetentionSeconds: 0,
  },
  manual_models: [],
  state: null,
});

const keyInput = () => screen.getByLabelText(apiKeyLabel) as HTMLInputElement;

describe('the API key field', () => {
  it('opens on the stored key, masked, and reveals it on demand', () => {
    renderInApp(<ProviderConfigHarness record={customRecord('sk-live-key')} />);

    const input = keyInput();
    expect(input.value).toBe('sk-live-key');
    expect(input.type).toBe('password');

    fireEvent.click(screen.getByRole('button', { name: showLabel }));
    expect(keyInput().type).toBe('text');
    expect(keyInput().value).toBe('sk-live-key');

    fireEvent.click(screen.getByRole('button', { name: hideLabel }));
    expect(keyInput().type).toBe('password');
  });
});
