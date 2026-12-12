import { fireEvent, screen, waitFor } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ProviderConfigHarness } from './upstream-kind-config-harness';
import type { UpstreamRecord } from '../../../src/api/types';
import { previewRecord, valuesFromRecord, type UpstreamEditorValues } from '../../../src/components/upstream-editor/data';
import { UpstreamKindConfigSection } from '../../../src/components/upstream-editor/upstream-kind-config';
import { i18n } from '../../../src/i18n';
import { upstreamRecord } from '../../api/upstream-fixture';
import { primeDefaultSession } from '../../test-session';
import { renderInApp } from '@floway-dev/web-winui/testing';

beforeEach(() => { primeDefaultSession(); });

const credentials = JSON.stringify({
  type: 'authorized_user',
  client_id: 'c',
  client_secret: 's',
  refresh_token: 'r',
  quota_project_id: 'quota-project',
}, null, 2);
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
  it('opens a saved multi-line credential masked as read-only and reveals it intact on demand', () => {
    const { container } = renderInApp(<ProviderConfigHarness record={vertexRecord(credentials)} />);

    const masked = container.querySelector('input[type="password"]') as HTMLInputElement;
    expect(masked.readOnly).toBe(true);
    expect(masked.value).not.toBe('');
    expect(masked.value).not.toContain('refresh_token');
    expect(screen.queryByRole('textbox', { name: new RegExp(i18n.t('upstreams.editor.vertex.credentials')) })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: showLabel }));
    expect(credentialsBox().value).toBe(credentials);

    fireEvent.click(screen.getByRole('button', { name: hideLabel }));
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
  });

  it('opens a new upstream on the box the document is pasted into and loads a multi-line credentials file intact', async () => {
    const { container } = renderInApp(<ProviderConfigHarness record={vertexRecord('', '')} />);
    expect(credentialsBox().value).toBe('');

    const file = new File([credentials], 'application_default_credentials.json', { type: 'application/json' });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });

    await waitFor(() => expect(container.querySelector('input[type="password"]')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: showLabel }));
    expect(credentialsBox().value).toBe(credentials);
  });

  it('keeps the paste box open when loading a credentials file fails', async () => {
    const { container } = renderInApp(<ProviderConfigHarness record={vertexRecord('', '')} />);
    const file = new File([credentials], 'application_default_credentials.json', { type: 'application/json' });
    vi.spyOn(file, 'text').mockRejectedValueOnce(new Error('unreadable'));

    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });

    await waitFor(() => expect(screen.getByText('unreadable')).not.toBeNull());
    expect(credentialsBox().value).toBe('');
  });

  it('keeps redacted credentials masked without a reveal button in read-only mode', () => {
    const redacted = upstreamRecord('up_vertex', {
      kind: 'vertex',
      config: { projectId: 'quota-project', location: 'global', credentialsSet: true },
      manual_models: [],
      state: null,
    });
    function ReadOnlyHarness({ record }: { record: UpstreamRecord }) {
      const form = useForm<UpstreamEditorValues>({ defaultValues: valuesFromRecord(record) });
      return <FormProvider {...form}><UpstreamKindConfigSection readOnly record={record} onPatch={vi.fn()} /></FormProvider>;
    }
    const { container } = renderInApp(<ReadOnlyHarness record={redacted} />);
    const masked = container.querySelector('input[type="password"]') as HTMLInputElement;
    expect(masked).not.toBeNull();
    expect(masked.value).not.toBe('');
    expect(screen.queryByRole('button', { name: showLabel })).toBeNull();
    expect(screen.queryByRole('textbox', { name: new RegExp(i18n.t('upstreams.editor.vertex.credentials')) })).toBeNull();
  });

  it('sends trimmed fields and keeps the credential field present on a saved record', () => {
    const record = vertexRecord(credentials);
    const values = valuesFromRecord(record);
    values.config = { ...values.config, projectId: ' quota-project ', location: ' us-east5 ', credentials: `\n${credentials}\n` };
    expect(previewRecord(record, values).config).toEqual({ projectId: 'quota-project', location: 'us-east5', credentials });
  });
});
