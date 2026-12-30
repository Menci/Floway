import { fireEvent, screen } from '@testing-library/react';
import { forwardRef, type PropsWithChildren } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

import type { UpstreamRecord } from '../../../src/api/types';
import { valuesFromRecord, type ModelListingFailure, type UpstreamEditorValues } from '../../../src/components/upstream-editor/data';
import { UpstreamWorkspace } from '../../../src/components/upstream-editor/workspace';
import { i18n } from '../../../src/i18n';
import { upstreamRecord } from '../../api/upstream-fixture';
import type { UpstreamModelConfig } from '@floway-dev/upstream-shared';
import { renderInApp } from '@floway-dev/web-winui/testing';

vi.mock('../../../src/components/upstream-editor/models-yaml-editor', () => ({
  default: () => null,
}));

vi.mock('@floway-dev/web-ui', async importOriginal => ({
  ...(await importOriginal<typeof import('@floway-dev/web-ui')>()),
  ScrollArea: forwardRef<HTMLDivElement, PropsWithChildren>(({ children }, ref) => <div ref={ref}>{children}</div>),
}));

const model = (id: string): UpstreamModelConfig => ({
  upstreamModelId: id,
  publicModelId: id,
  display_name: id,
  kind: 'generation',
  endpoints: { openaiResponses: {} },
});

const customRecord = (overrides: {
  id?: string;
  fetchEnabled: boolean;
  fetchedAt?: number | null;
  lastError?: { message: string; at: number } | null;
  manualModels?: UpstreamModelConfig[];
}): UpstreamRecord => upstreamRecord(overrides.id ?? 'up_custom', {
  name: 'Custom',
  kind: 'custom',
  config: {
    baseUrl: 'https://example.com',
    apiKey: '',
    endpoints: { openaiResponses: {} },
    ingressHeadersRules: [],
    modelsFetch: { enabled: overrides.fetchEnabled, authStyle: 'bearer' },
    openaiResponsesRetentionSeconds: 0,
    openaiResponsesWebSocket: false,
  },
  manual_models: overrides.manualModels ?? [],
  modelsCache: {
    fetchedAt: overrides.fetchedAt ?? null,
    lastError: overrides.lastError ?? null,
    modelCount: overrides.manualModels?.length ?? 0,
  },
  state: null,
});

const copilotRecord = (overrides?: {
  id?: string;
  fetchedAt?: number | null;
  lastError?: { message: string; at: number } | null;
}): UpstreamRecord => upstreamRecord(overrides?.id ?? 'up_copilot', {
  name: 'Copilot',
  kind: 'copilot',
  config: {
    githubHost: 'github.com',
    githubToken: 'secret',
    user: { id: 1, login: 'operator', name: null, avatar_url: 'https://example.com/avatar' },
  },
  modelsCache: {
    fetchedAt: overrides?.fetchedAt ?? null,
    lastError: overrides?.lastError ?? null,
    modelCount: 1,
  },
  state: null,
});

function Harness({
  record,
  discovered = [],
  modelsError = null,
  overrideFormConfig,
}: {
  record: UpstreamRecord;
  discovered?: UpstreamModelConfig[];
  modelsError?: ModelListingFailure | null;
  overrideFormConfig?: (defaults: UpstreamEditorValues) => UpstreamEditorValues;
}) {
  const defaults = valuesFromRecord(record);
  const form = useForm<UpstreamEditorValues>({
    defaultValues: overrideFormConfig ? overrideFormConfig(defaults) : defaults,
  });
  return (
    <MemoryRouter initialEntries={['/?tab=models']}>
      <FormProvider {...form}>
        <UpstreamWorkspace
          discovered={discovered}
          editLevel="full"
          modelsError={modelsError}
          modelsLoading={false}
          modelsYamlDraft={null}
          record={record}
          onModelsYamlDraftChange={vi.fn()}
          onRefreshModels={vi.fn()}
        />
      </FormProvider>
    </MemoryRouter>
  );
}

describe('UpstreamWorkspace models command bar and sync footer', () => {
  it('omits refresh action and sync status for custom upstreams with model fetch disabled', () => {
    const record = customRecord({
      fetchEnabled: false,
      fetchedAt: Date.now() - 60_000,
      manualModels: [model('manual-a'), model('manual-b')],
    });
    renderInApp(<Harness record={record} />);

    expect(screen.queryByRole('button', { name: i18n.t('models.editor.refreshAuto') })).toBeNull();
    expect(screen.queryByRole('button', { name: i18n.t('models.editor.refresh') })).toBeNull();
    expect(screen.getByRole('button', { name: i18n.t('models.editor.editAsYaml') })).toBeTruthy();
    expect(screen.getByRole('button', { name: i18n.t('models.editor.add') })).toBeTruthy();
    expect(screen.getByText(i18n.t('models.editor.summaryManual', { count: 2 }))).toBeTruthy();
    expect(document.querySelector('time')).toBeNull();
  });

  it('scopes sync status to auto-discovered models on hybrid upstreams and updates count while filtering', () => {
    const fetchedAt = Date.now() - 5 * 60_000;
    const record = customRecord({
      fetchEnabled: true,
      fetchedAt,
      manualModels: [model('manual-a')],
    });
    renderInApp(<Harness discovered={[model('auto-b'), model('auto-c')]} record={record} />);

    expect(screen.getByRole('button', { name: i18n.t('models.editor.refreshAuto') })).toBeTruthy();
    expect(screen.getByText(i18n.t('models.editor.summaryHybrid', { count: 3, manual: 1, auto: 2 }))).toBeTruthy();
    const timeEl = document.querySelector('time');
    expect(timeEl).not.toBeNull();
    expect(timeEl!.textContent).toContain('Auto-discovered synced');

    const search = screen.getByRole('textbox', { name: i18n.t('models.editor.search') });
    fireEvent.change(search, { target: { value: 'auto-' } });
    expect(screen.getByText(i18n.t('models.editor.summaryFiltered', { shown: 2, count: 3 }))).toBeTruthy();

    fireEvent.change(search, { target: { value: 'no-such-model' } });
    expect(screen.getByText(i18n.t('models.editor.noMatches'))).toBeTruthy();
  });

  it('uses the just-now label immediately after a sync completes', () => {
    const record = customRecord({ fetchEnabled: true, fetchedAt: Date.now(), manualModels: [] });
    renderInApp(<Harness discovered={[model('auto-a')]} record={record} />);
    expect(document.querySelector('time')?.textContent).toBe(i18n.t('models.editor.syncAutoNow'));
  });

  it('shows pending-save hint when auto-fetch is toggled on in an unsaved draft', () => {
    const record = customRecord({ fetchEnabled: false, fetchedAt: null, manualModels: [model('manual-a')] });
    if (record.kind !== 'custom') throw new Error('expected custom upstream');
    renderInApp(
      <Harness
        record={record}
        overrideFormConfig={defaults => ({
          ...defaults,
          config: {
            ...record.config,
            modelsFetch: { enabled: true, authStyle: 'bearer' },
          },
        })}
      />,
    );

    expect(screen.getByRole('button', { name: i18n.t('models.editor.refreshAuto') })).toBeTruthy();
    expect(screen.getByText(i18n.t('models.editor.syncAutoPendingSave'))).toBeTruthy();
    expect(document.querySelector('time')).toBeNull();
  });

  it('shows concise remote summary without manual controls and withholds refresh before save', () => {
    const persisted = copilotRecord({ fetchedAt: Date.now() - 2 * 60_000 });
    const first = renderInApp(<Harness discovered={[model('gpt-5'), model('claude-sonnet')]} record={persisted} />);

    expect(screen.getByRole('button', { name: i18n.t('models.editor.refresh') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: i18n.t('models.editor.add') })).toBeNull();
    expect(screen.queryByRole('button', { name: i18n.t('models.editor.editAsYaml') })).toBeNull();
    expect(screen.getByText(i18n.t('models.editor.summaryCount', { count: 2 }))).toBeTruthy();
    expect(document.querySelector('time')?.textContent).toContain('Synced');
    first.unmount();

    const unsaved = copilotRecord({ id: '', fetchedAt: null });
    renderInApp(<Harness discovered={[]} record={unsaved} />);
    expect(screen.queryByRole('button', { name: i18n.t('models.editor.refresh') })).toBeNull();
    expect(screen.getByText(i18n.t('models.editor.syncPendingSave'))).toBeTruthy();
    expect(screen.getByText(i18n.t('models.editor.empty'))).toBeTruthy();
  });

  it('surfaces persisted background sync errors in the warning banner and yields to live errors', () => {
    const failed = copilotRecord({
      fetchedAt: Date.now() - 60_000,
      lastError: { message: 'HTTP 401 unauthorized', at: Date.parse('2026-10-01T00:00:00Z') },
    });
    const first = renderInApp(<Harness discovered={[model('gpt-5')]} record={failed} />);
    expect(screen.getByText(/HTTP 401 unauthorized/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: i18n.t('models.editor.copyError') })).toHaveLength(1);
    first.unmount();

    renderInApp(
      <Harness
        discovered={[model('gpt-5')]}
        modelsError={{ message: 'Live 503 failure', upstreamResponse: null }}
        record={failed}
      />,
    );
    expect(screen.getByText(/Live 503 failure/)).toBeTruthy();
    expect(screen.queryByText(/HTTP 401 unauthorized/)).toBeNull();
    expect(screen.getAllByRole('button', { name: i18n.t('models.editor.copyError') })).toHaveLength(1);
  });
});
