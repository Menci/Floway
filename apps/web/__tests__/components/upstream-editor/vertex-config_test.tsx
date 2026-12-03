import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { ProviderConfigHarness } from './upstream-kind-config-harness';
import { previewRecord, valuesFromRecord } from '../../../src/components/upstream-editor/data';
import { i18n } from '../../../src/i18n';
import { upstreamRecord } from '../../api/upstream-fixture';
import { renderInApp } from '../../render';
import { primeDefaultSession } from '../../test-session';

beforeEach(() => { primeDefaultSession(); });

const credentials = '{"type":"authorized_user","client_id":"c","client_secret":"s","refresh_token":"r","quota_project_id":"quota-project"}';
const showLabel = i18n.t('upstreams.editor.vertex.showCredentials');
const hideLabel = i18n.t('upstreams.editor.vertex.hideCredentials');

const vertexRecord = (stored: string, id = 'up_vertex') => upstreamRecord(id, {
  kind: 'vertex',
  config: { projectId: 'quota-project', location: 'global', credentials: stored },
  manual_models: [],
  state: null,
});

const credentialsBox = () => screen.getByRole('textbox', { name: new RegExp(i18n.t('upstreams.editor.vertex.credentials')) }) as HTMLTextAreaElement;

describe('the Vertex AI config section', () => {
  it('opens a saved credential masked and reveals the document on demand', () => {
    const { container } = renderInApp(<ProviderConfigHarness record={vertexRecord(credentials)} />);

    const masked = container.querySelector('input[type="password"]') as HTMLInputElement;
    expect(masked.value).toBe(credentials);
    expect(screen.queryByRole('textbox', { name: new RegExp(i18n.t('upstreams.editor.vertex.credentials')) })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: showLabel }));
    expect(credentialsBox().value).toBe(credentials);

    fireEvent.click(screen.getByRole('button', { name: hideLabel }));
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
  });

  it('opens a new upstream on the box the document is pasted into and loads a credentials file', async () => {
    const { container } = renderInApp(<ProviderConfigHarness record={vertexRecord('', '')} />);
    expect(credentialsBox().value).toBe('');

    const file = new File([credentials], 'application_default_credentials.json', { type: 'application/json' });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });

    await waitFor(() => expect((container.querySelector('input[type="password"]') as HTMLInputElement | null)?.value).toBe(credentials));
  });

  it('sends trimmed fields and keeps the credential field present on a saved record', () => {
    const record = vertexRecord(credentials);
    const values = valuesFromRecord(record);
    values.config = { ...values.config, projectId: ' quota-project ', location: ' us-east5 ', credentials: `\n${credentials}\n` };
    expect(previewRecord(record, values).config).toEqual({ projectId: 'quota-project', location: 'us-east5', credentials });
  });
});
