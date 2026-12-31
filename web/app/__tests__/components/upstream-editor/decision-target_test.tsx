import { fireEvent, screen } from '@testing-library/react';
import { forwardRef, useState } from 'react';
import type { PropsWithChildren } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import type { UpstreamRecord } from '../../../src/api/types';
import { valuesFromRecord, type UpstreamEditorValues } from '../../../src/components/upstream-editor/data';
import { ModelDetail } from '../../../src/components/upstream-editor/model-detail';
import { UpstreamWorkspace, type ModelsYamlDraft } from '../../../src/components/upstream-editor/workspace';
import { i18n } from '../../../src/i18n';
import { upstreamRecord } from '../../api/upstream-fixture';
import type { DecisionTarget, UpstreamModelConfig } from '@floway-dev/upstream-shared';
import { renderInApp } from '@floway-dev/web-winui/testing';

vi.mock('../../../src/components/upstream-editor/models-yaml-editor', () => ({
  default: ({ onChange, value }: { onChange: (value: string) => void; value: string }) => (
    <textarea aria-label="YAML models" onChange={event => onChange(event.target.value)} value={value} />
  ),
}));

vi.mock('@floway-dev/web-ui', async importOriginal => ({
  ...(await importOriginal<typeof import('@floway-dev/web-ui')>()),
  ScrollArea: forwardRef<HTMLDivElement, PropsWithChildren>(({ children }, ref) => <div ref={ref}>{children}</div>),
}));

const models = (key: string) => i18n.t(`models.editor.${key}`);

const renderDetail = ({
  onChange = vi.fn(),
  readOnly = false,
  record,
  source,
  config,
  hasAuto = source === 'auto',
}: {
  onChange?: (value: UpstreamModelConfig) => void;
  readOnly?: boolean;
  record: UpstreamRecord;
  source: 'auto' | 'manual';
  config: UpstreamModelConfig;
  hasAuto?: boolean;
}) => renderInApp(
  <ModelDetail
    onChange={onChange}
    onDelete={vi.fn()}
    onSourceChange={vi.fn()}
    onUpstreamModelIdCommit={vi.fn()}
    readOnly={readOnly}
    record={record}
    revealValidation={false}
    row={{ key: `${source}:${config.upstreamModelId}`, source, config, manualIndex: source === 'manual' ? 0 : null, hasAuto }}
    section="details"
    upstreamOptions={{}}
  />,
);

function WorkspaceHarness({
  discovered = [],
  source,
}: {
  discovered?: UpstreamModelConfig[];
  source: UpstreamRecord;
}) {
  const form = useForm<UpstreamEditorValues>({ defaultValues: valuesFromRecord(source) });
  const [modelsYamlDraft, setModelsYamlDraft] = useState<ModelsYamlDraft | null>(null);
  return (
    <MemoryRouter>
      <FormProvider {...form}>
        <UpstreamWorkspace
          editLevel="full"
          discovered={discovered}
          modelsYamlDraft={modelsYamlDraft}
          modelsLoading={false}
          modelsError={null}
          onModelsYamlDraftChange={setModelsYamlDraft}
          onRefreshModels={vi.fn()}
          record={source}
        />
      </FormProvider>
    </MemoryRouter>
  );
}

describe('decision target display in model editor', () => {
  it('displays read-only protocol and effective API path for Copilot auto-discovered decision models', () => {
    const copilot = upstreamRecord('up_copilot', {
      kind: 'copilot',
      config: {
        githubHost: 'github.com',
        user: { login: 'octocat', avatar_url: '', name: null, id: 1 },
      },
      state: null,
    });

    const systemOne = renderDetail({
      readOnly: true,
      record: copilot,
      source: 'auto',
      config: {
        upstreamModelId: 'microsoft-decision-1-1',
        publicModelId: 'microsoft-decision-1-1',
        display_name: 'Microsoft-Decision-1.1',
        kind: 'decision',
        endpoints: { decision: {} },
        decisionTarget: { protocol: 'typesafe-systemone' },
      },
    });
    expect(screen.getByRole('combobox', { name: models('decisionProtocol') }).textContent).toBe('System One');
    expect(screen.getByRole('combobox', { name: models('decisionProtocol') }).getAttribute('aria-readonly')).toBe('true');
    const systemOnePath = screen.getByRole<HTMLInputElement>('textbox', { name: models('decisionPathReadOnly') });
    expect(systemOnePath.value).toBe('/v1/systemone');
    expect(systemOnePath.readOnly).toBe(true);
    expect(screen.queryByText(models('decisionPathHint'))).toBeNull();
    systemOne.unmount();

    renderDetail({
      readOnly: true,
      record: copilot,
      source: 'auto',
      config: {
        upstreamModelId: 'gpt-6-luna-decisions',
        publicModelId: 'gpt-6-luna-decisions',
        display_name: 'GPT-6-Luna-Decisions',
        kind: 'decision',
        endpoints: { decision: {} },
        decisionTarget: { protocol: 'openai-decisions' },
      },
    });
    expect(screen.getByRole('combobox', { name: models('decisionProtocol') }).textContent).toBe('OpenAI Decisions');
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: models('decisionPathReadOnly') }).value).toBe('/v1/decisions');
  });

  it('displays fixed read-only decision targets for Azure and Vertex manual models', () => {
    const azure = upstreamRecord('up_azure', {
      kind: 'azure',
      config: { endpoint: 'https://example.openai.azure.com', apiKey: '' },
      manual_models: [],
      state: null,
    });
    const azureView = renderDetail({
      record: azure,
      source: 'manual',
      config: {
        upstreamModelId: 'decision-deploy',
        kind: 'decision',
        endpoints: { decision: {} },
      },
    });
    expect(screen.getByRole('combobox', { name: models('decisionProtocol') }).textContent).toBe('System One');
    expect(screen.getByRole('combobox', { name: models('decisionProtocol') }).getAttribute('aria-readonly')).toBe('true');
    const azurePath = screen.getByRole<HTMLInputElement>('textbox', { name: models('decisionPathReadOnly') });
    expect(azurePath.value).toBe('/v1/systemone');
    expect(azurePath.readOnly).toBe(true);
    azureView.unmount();

    const vertex = upstreamRecord('up_vertex', {
      kind: 'vertex',
      config: { projectId: 'demo', location: 'global', credentials: '' },
      manual_models: [],
      state: null,
    });
    renderDetail({
      record: vertex,
      source: 'manual',
      config: {
        upstreamModelId: 'gemini-decision-1',
        kind: 'decision',
        endpoints: { decision: {} },
      },
    });
    expect(screen.getByRole('combobox', { name: models('decisionProtocol') }).textContent).toBe('Gemini Decisions');
    expect(screen.getByRole('combobox', { name: models('decisionProtocol') }).getAttribute('aria-readonly')).toBe('true');
    expect(screen.queryByRole('textbox', { name: models('decisionPathReadOnly') })).toBeNull();
    expect(screen.queryByRole('textbox', { name: models('decisionPath') })).toBeNull();
  });

  it('strips provider-derived decisionTarget when switching an Ollama auto model to manual while keeping read-only display', async () => {
    const ollama = upstreamRecord('up_ollama', {
      kind: 'ollama',
      config: { baseUrl: 'http://127.0.0.1:11434', apiKey: '', cloudUsage: false },
      manual_models: [],
      state: null,
    });

    renderInApp(
      <WorkspaceHarness
        source={ollama}
        discovered={[
          {
            upstreamModelId: 'decision-1',
            publicModelId: 'decision-1',
            display_name: 'Decision 1',
            kind: 'decision',
            endpoints: { decision: {} },
            decisionTarget: { protocol: 'typesafe-systemone' },
          },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: i18n.t('models.editor.editNamed', { name: 'Decision 1' }) }));
    expect(screen.getByRole('combobox', { name: models('decisionProtocol') }).textContent).toBe('System One');
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: models('decisionPathReadOnly') }).value).toBe('/v1/systemone');

    fireEvent.click(screen.getByRole('radio', { name: models('manual') }));
    expect(screen.getByRole('combobox', { name: models('decisionProtocol') }).textContent).toBe('System One');
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: models('decisionPathReadOnly') }).value).toBe('/v1/systemone');

    fireEvent.click(screen.getByRole('button', { name: models('back') }));
    fireEvent.click(screen.getByRole('button', { name: models('editAsYaml') }));
    const yaml = (await screen.findByLabelText('YAML models') as HTMLTextAreaElement).value;
    const parsed = parse(yaml) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ upstreamModelId: 'decision-1', kind: 'decision' });
    expect(parsed[0]).not.toHaveProperty('decisionTarget');
  });

  it('keeps Custom decision target editable when writable and shows effective path when read-only', () => {
    const custom = upstreamRecord('up_custom', {
      kind: 'custom',
      config: {
        baseUrl: 'https://example.com',
        apiKey: '',
        endpoints: { openaiResponses: {} },
        ingressHeadersRules: [],
        modelsFetch: { enabled: false, authStyle: 'bearer' },
        openaiResponsesRetentionSeconds: 0,
        openaiResponsesWebSocket: false,
      },
      manual_models: [],
      state: null,
    });

    const onChange = vi.fn();
    const editable = renderDetail({
      onChange,
      record: custom,
      source: 'manual',
      config: {
        upstreamModelId: 'custom-decision',
        kind: 'decision',
        endpoints: { decision: {} },
        decisionTarget: { protocol: 'typesafe-systemone', extra: 'kept' } as DecisionTarget,
      },
    });
    const overrideInput = screen.getByRole<HTMLInputElement>('textbox', { name: models('decisionPath') });
    expect(overrideInput.readOnly).toBe(false);
    expect(overrideInput.value).toBe('');
    expect(overrideInput.placeholder).toBe('/v1/systemone');
    expect(screen.getByText(models('decisionPathHint'))).toBeTruthy();
    fireEvent.change(overrideInput, { target: { value: ' /custom/decisions ' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      decisionTarget: { protocol: 'typesafe-systemone', path: '/custom/decisions', extra: 'kept' },
    }));
    editable.unmount();

    const clearChange = vi.fn();
    const clearable = renderDetail({
      onChange: clearChange,
      record: custom,
      source: 'manual',
      config: {
        upstreamModelId: 'custom-decision',
        kind: 'decision',
        endpoints: { decision: {} },
        decisionTarget: { protocol: 'typesafe-systemone', path: '/custom/decisions', extra: 'kept' } as DecisionTarget,
      },
    });
    fireEvent.change(screen.getByRole<HTMLInputElement>('textbox', { name: models('decisionPath') }), { target: { value: '   ' } });
    expect(clearChange).toHaveBeenLastCalledWith(expect.objectContaining({
      decisionTarget: { protocol: 'typesafe-systemone', extra: 'kept' },
    }));
    expect(clearChange.mock.calls.at(-1)?.[0].decisionTarget).not.toHaveProperty('path');
    clearable.unmount();

    renderDetail({
      readOnly: true,
      record: custom,
      source: 'manual',
      config: {
        upstreamModelId: 'custom-decision',
        kind: 'decision',
        endpoints: { decision: {} },
        decisionTarget: { protocol: 'typesafe-systemone', path: '/custom/systemone' },
      },
    });
    const readOnlyInput = screen.getByRole<HTMLInputElement>('textbox', { name: models('decisionPathReadOnly') });
    expect(readOnlyInput.readOnly).toBe(true);
    expect(readOnlyInput.value).toBe('/custom/systemone');
    expect(screen.queryByText(models('decisionPathHint'))).toBeNull();
  });
});
