import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { vertexWebRegistration } from '../src';
import { vertexWebEn } from '../src/locales/en';
import type { VertexDashboardUpstreamRecord } from '@floway-dev/upstream-vertex-control-plane';
import { createUpstreamWebTestRecord, UpstreamConfigSectionHarness } from '@floway-dev/upstream-web/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

const credentials = JSON.stringify({
  type: 'authorized_user',
  client_id: 'c',
  client_secret: 's',
  refresh_token: 'r',
  quota_project_id: 'quota-project',
}, null, 2);
const showLabel = vertexWebEn.editor.showCredentials;
const hideLabel = vertexWebEn.editor.hideCredentials;

const vertexRecord = (stored: string, id = 'up_vertex'): VertexDashboardUpstreamRecord =>
  createUpstreamWebTestRecord<VertexDashboardUpstreamRecord>(id, {
    kind: 'vertex',
    config: { projectId: 'quota-project', location: 'global', credentials: stored },
    manual_models: [],
    state: null,
  });

const credentialsBox = () =>
  screen.getByRole('textbox', { name: new RegExp(vertexWebEn.editor.credentials) }) as HTMLTextAreaElement;

describe('the Vertex AI config section', () => {
  it('opens a saved multi-line credential masked as read-only and reveals it intact on demand', () => {
    const { container } = renderInApp(
      <UpstreamConfigSectionHarness record={vertexRecord(credentials)} registration={vertexWebRegistration} />,
    );

    const masked = container.querySelector('input[type="password"]') as HTMLInputElement;
    expect(masked.readOnly).toBe(true);
    expect(masked.value).not.toBe('');
    expect(masked.value).not.toContain('refresh_token');
    expect(screen.queryByRole('textbox', { name: new RegExp(vertexWebEn.editor.credentials) })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: showLabel }));
    expect(credentialsBox().value).toBe(credentials);

    fireEvent.click(screen.getByRole('button', { name: hideLabel }));
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
  });

  it('opens a new upstream on the box the document is pasted into and loads a multi-line credentials file intact', async () => {
    const { container } = renderInApp(
      <UpstreamConfigSectionHarness record={vertexRecord('', '')} registration={vertexWebRegistration} />,
    );
    expect(credentialsBox().value).toBe('');

    const file = new File([credentials], 'application_default_credentials.json', { type: 'application/json' });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });

    await waitFor(() => expect(container.querySelector('input[type="password"]')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: showLabel }));
    expect(credentialsBox().value).toBe(credentials);
  });

  it('keeps the paste box open when loading a credentials file fails', async () => {
    const { container } = renderInApp(
      <UpstreamConfigSectionHarness record={vertexRecord('', '')} registration={vertexWebRegistration} />,
    );
    const file = new File([credentials], 'application_default_credentials.json', { type: 'application/json' });
    vi.spyOn(file, 'text').mockRejectedValueOnce(new Error('unreadable'));

    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });

    await waitFor(() => expect(screen.getByText('unreadable')).not.toBeNull());
    expect(credentialsBox().value).toBe('');
  });

  it('keeps redacted credentials masked without a reveal button in read-only mode', () => {
    const redacted = createUpstreamWebTestRecord<VertexDashboardUpstreamRecord>('up_vertex', {
      kind: 'vertex',
      config: { projectId: 'quota-project', location: 'global', credentialsSet: true },
      manual_models: [],
      state: null,
    });
    const { container } = renderInApp(
      <UpstreamConfigSectionHarness readOnly record={redacted} registration={vertexWebRegistration} />,
    );
    const masked = container.querySelector('input[type="password"]') as HTMLInputElement;
    expect(masked).not.toBeNull();
    expect(masked.value).not.toBe('');
    expect(screen.queryByRole('button', { name: showLabel })).toBeNull();
    expect(screen.queryByRole('textbox', { name: new RegExp(vertexWebEn.editor.credentials) })).toBeNull();
  });

  it('sends trimmed fields and keeps the credential field present on a saved record', () => {
    const record = vertexRecord(credentials);
    const prepared = vertexWebRegistration.prepareFormConfig(record);
    const normalized = vertexWebRegistration.normalizeSubmitConfig({
      ...prepared,
      projectId: ' quota-project ',
      location: ' us-east5 ',
      credentials: `\n${credentials}\n`,
    });
    expect(normalized).toEqual({ projectId: 'quota-project', location: 'us-east5', credentials });
  });
});
