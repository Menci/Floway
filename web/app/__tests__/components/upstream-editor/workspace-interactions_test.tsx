import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { forwardRef, useState } from 'react';
import type { PropsWithChildren } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { createBrowserRouter, MemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import type { UpstreamRecord } from '../../../src/api/types';
import type { UpstreamEditorValues } from '../../../src/components/upstream-editor/data';
import { valuesFromRecord } from '../../../src/components/upstream-editor/data';
import { UpstreamWorkspace, type ModelsYamlDraft } from '../../../src/components/upstream-editor/workspace';
import { i18n } from '../../../src/i18n';
import { upstreamRecord } from '../../api/upstream-fixture';
import type { GenerationModelInfo, UpstreamModelConfig } from '@floway-dev/upstream-shared';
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

const model = (id: string, generation?: GenerationModelInfo) => ({
  upstreamModelId: id,
  publicModelId: id,
  display_name: id,
  kind: 'generation' as const,
  endpoints: { openaiResponses: {} },
  ...(generation ? { generation } : {}),
});

const record = upstreamRecord('up_test', {
  name: 'Test',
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
  manual_models: [model('model-a'), model('model-b')],
  state: null,
});
if (record.kind !== 'custom') throw new Error('test fixture must be a custom upstream');

function Harness({ discovered = [], source = record }: { discovered?: UpstreamModelConfig[]; source?: UpstreamRecord }) {
  const form = useForm<UpstreamEditorValues>({ defaultValues: valuesFromRecord(source) });
  const [modelsYamlDraft, setModelsYamlDraft] = useState<ModelsYamlDraft | null>(null);
  return (
    // The workspace reads which tab and which model it is on out of the search,
    // so it needs a router to read one from.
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

// The subject here is the field array, not the wording. Resolving the queries
// through the resources keeps a copy edit from failing this suite as though the
// workspace had broken.
const models = (key: string) => i18n.t(`models.editor.${key}`);

describe('upstream model workspace field-array transitions', () => {
  const detailLabel = models('imageDetailOriginal');

  it('keeps the same focused input while a new model ID changes', async () => {
    renderInApp(<Harness />);
    const table = screen.getByRole('table', { name: models('title') });

    fireEvent.click(screen.getByRole('button', { name: models('add') }));
    const input = screen.getByRole('textbox', { name: models('upstreamId') });
    input.focus();
    fireEvent.change(input, { target: { value: 'm' } });

    await waitFor(() => expect(screen.queryByRole('table', { name: models('title') })).toBe(null));
    expect(table.isConnected).toBe(false);
    expect(screen.getByRole('textbox', { name: models('upstreamId') })).toBe(input);
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'model-new' } });
    expect(screen.getByRole('textbox', { name: models('upstreamId') })).toBe(input);
    expect((input as HTMLInputElement).value).toBe('model-new');
    fireEvent.blur(input);
    expect(screen.getByRole('textbox', { name: models('upstreamId') })).toBe(input);
  });

  it('keeps temporarily duplicate IDs attached to separate rows while swapping them', async () => {
    renderInApp(<Harness />);

    fireEvent.click(screen.getByRole('button', { name: i18n.t('models.editor.editNamed', { name: 'model-a' }) }));
    const firstInput = screen.getByRole('textbox', { name: models('upstreamId') });
    fireEvent.change(firstInput, { target: { value: 'model-b' } });
    fireEvent.blur(firstInput);
    expect(screen.getByRole('textbox', { name: models('upstreamId') })).toBe(firstInput);
    fireEvent.click(screen.getByRole('button', { name: models('back') }));

    await screen.findByRole('table', { name: models('title') });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('models.editor.editNamed', { name: 'model-b' }) }));
    const secondInput = screen.getByRole('textbox', { name: models('upstreamId') });
    expect(secondInput).not.toBe(firstInput);
    fireEvent.click(screen.getByRole('tab', { name: models('options') }));
    fireEvent.click(screen.getByRole('tab', { name: models('details') }));
    const reopenedSecondInput = screen.getByRole('textbox', { name: models('upstreamId') });
    fireEvent.change(reopenedSecondInput, { target: { value: 'model-a' } });
    fireEvent.blur(reopenedSecondInput);
    expect(screen.getByRole('textbox', { name: models('upstreamId') })).toBe(reopenedSecondInput);
    fireEvent.click(screen.getByRole('button', { name: models('back') }));

    await screen.findByRole('table', { name: models('title') });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('models.editor.editNamed', { name: 'model-a' }) }));
    expect((screen.getByRole('textbox', { name: models('upstreamId') }) as HTMLInputElement).value).toBe('model-b');
    fireEvent.click(screen.getByRole('button', { name: models('back') }));
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('models.editor.editNamed', { name: 'model-b' }) }));
    expect((screen.getByRole('textbox', { name: models('upstreamId') }) as HTMLInputElement).value).toBe('model-a');
  });

  it('reports a missing model ID only after it prevents returning to the list', async () => {
    renderInApp(<Harness />);

    fireEvent.click(screen.getByRole('button', { name: models('add') }));
    expect(screen.queryByRole('alert')).toBe(null);
    fireEvent.click(screen.getByRole('button', { name: models('back') }));

    expect(screen.queryByRole('table', { name: models('title') })).toBe(null);
    expect(screen.getByText(models('upstreamIdRequired'))).toBeTruthy();
    const input = screen.getByRole('textbox', { name: models('upstreamId') });
    fireEvent.change(input, { target: { value: 'model-new' } });
    expect(screen.queryByText(models('upstreamIdRequired'))).toBe(null);
    fireEvent.click(screen.getByRole('button', { name: models('back') }));
    expect(screen.getByRole('table', { name: models('title') })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: models('editAsYaml') }));
    const yamlEditor = await screen.findByLabelText('YAML models') as HTMLTextAreaElement;
    expect(parse(yamlEditor.value)).toContainEqual(expect.objectContaining({
      upstreamModelId: 'model-new',
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
    }));

    fireEvent.change(yamlEditor, { target: { value: 'not: a-list' } });
    fireEvent.click(screen.getByRole('button', { name: models('editWithUi') }));
    expect(await screen.findByText(i18n.t('models.editor.yamlErrors.notArray'))).toBeTruthy();
    expect(screen.queryByRole('table', { name: models('title') })).toBeNull();

    fireEvent.change(yamlEditor, {
      target: {
        value: '- upstreamModelId: yaml-applied\n  publicModelId: yaml-applied\n  kind: generation\n  endpoints:\n    openaiResponses: {}\n',
      },
    });
    fireEvent.click(screen.getByRole('button', { name: models('editWithUi') }));
    expect(await screen.findByRole('table', { name: models('title') })).toBeTruthy();
    expect(screen.getByRole('button', { name: i18n.t('models.editor.editNamed', { name: 'yaml-applied' }) })).toBeTruthy();
  });

  it('initializes, preserves, and clears original-detail support with image input', () => {
    const withGeneration = (generation: GenerationModelInfo): UpstreamRecord => ({
      ...record,
      manual_models: [model('model-a', generation)],
    });

    const first = renderInApp(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('models.editor.editNamed', { name: 'model-a' }) }));
    fireEvent.click(screen.getByRole('switch', { name: models('imageInput') }));
    expect(screen.getByRole<HTMLInputElement>('switch', { name: detailLabel }).checked).toBe(false);
    first.unmount();

    const second = renderInApp(<Harness source={withGeneration({ image_detail_original: true })} />);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('models.editor.editNamed', { name: 'model-a' }) }));
    expect(screen.queryByRole('switch', { name: detailLabel })).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: models('imageInput') }));
    expect(screen.getByRole<HTMLInputElement>('switch', { name: detailLabel }).checked).toBe(true);
    second.unmount();

    renderInApp(<Harness source={withGeneration({ modalities: { input: ['text', 'image'], output: ['text'] }, image_detail_original: true })} />);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('models.editor.editNamed', { name: 'model-a' }) }));
    fireEvent.click(screen.getByRole('switch', { name: models('imageInput') }));
    expect(screen.queryByRole('switch', { name: detailLabel })).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: models('imageInput') }));
    expect(screen.getByRole<HTMLInputElement>('switch', { name: detailLabel }).checked).toBe(false);
  });

  it('derives visible capabilities and modality constraints from selected generation endpoints', () => {
    const source: UpstreamRecord = {
      ...record,
      manual_models: [model('model-a', { modalities: { input: ['text', 'image'], output: ['text'] } })],
    };
    renderInApp(<Harness source={source} />);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('models.editor.editNamed', { name: 'model-a' }) }));

    const textOutput = () => screen.getByRole<HTMLInputElement>('switch', { name: models('textOutput') });
    const imageOutput = () => screen.getByRole<HTMLInputElement>('switch', { name: models('imageOutput') });

    expect(textOutput().checked).toBe(true);
    expect(imageOutput().checked).toBe(false);
    expect(imageOutput().disabled).toBe(false);
    expect(screen.getByText(models('reasoning'))).toBeTruthy();
    expect(screen.getByText(models('opaqueBlobCompatibility'))).toBeTruthy();

    fireEvent.click(screen.getByRole('checkbox', { name: 'OpenAI Images Generations' }));
    expect(imageOutput().checked).toBe(true);
    expect(imageOutput().disabled).toBe(true);
    expect(textOutput().checked).toBe(true);
    expect(textOutput().disabled).toBe(false);

    fireEvent.click(screen.getByRole('checkbox', { name: 'OpenAI Responses' }));
    expect(screen.queryByText(models('capabilities'))).toBeNull();
    expect(screen.queryByRole('switch', { name: models('textOutput') })).toBeNull();
    expect(screen.queryByRole('switch', { name: models('imageOutput') })).toBeNull();
    expect(screen.queryByText(models('reasoning'))).toBeNull();
    expect(screen.queryByText(models('opaqueBlobCompatibility'))).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Gemini GenerateContent' }));
    expect(screen.getByText(models('capabilities'))).toBeTruthy();
    expect(screen.getByText(models('reasoning'))).toBeTruthy();
    expect(screen.getByText(models('opaqueBlobCompatibility'))).toBeTruthy();
    expect(imageOutput().checked).toBe(true);
    expect(imageOutput().disabled).toBe(true);
    expect(textOutput().checked).toBe(true);
    expect(textOutput().disabled).toBe(false);

    fireEvent.click(textOutput());
    expect(textOutput().checked).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: 'OpenAI Images Generations' }));
    expect(imageOutput().checked).toBe(true);
    expect(imageOutput().disabled).toBe(true);
    fireEvent.click(textOutput());
    expect(textOutput().checked).toBe(true);
    expect(imageOutput().disabled).toBe(false);

    fireEvent.click(screen.getByRole('checkbox', { name: 'OpenAI Completions' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Gemini GenerateContent' }));
    expect(screen.getByText(models('capabilities'))).toBeTruthy();
    expect(screen.getByLabelText(i18n.t('models.limits.context'))).toBeTruthy();
    expect(screen.queryByRole('switch', { name: models('textInput') })).toBeNull();
    expect(screen.queryByRole('switch', { name: models('textOutput') })).toBeNull();
    expect(screen.queryByText(models('reasoning'))).toBeNull();
    expect(screen.queryByText(models('opaqueBlobCompatibility'))).toBeNull();
  });

  it('switches immediately to the target model detail on same-path popstate, Back, and Forward without painting stale model fields', async () => {
    const mixedRecord = upstreamRecord('up_mixed', {
      name: 'Mixed',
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
      manual_models: [
        {
          ...model('chat'),
          pricing: { entries: [{ rates: { input_tokens: '0.000001' } }] },
        },
        {
          upstreamModelId: 'rank',
          publicModelId: 'rank',
          display_name: 'rank',
          kind: 'rerank',
          endpoints: { rerank: {} },
          rerankTarget: { protocol: 'cohere-v2' },
        },
      ],
      state: null,
    });

    const initialHref = `${window.location.pathname}${window.location.search}`;
    window.history.replaceState({ idx: 0, key: 'chat' }, '', '/editor?tab=models&model=chat');

    const renderedIds: string[] = [];
    function BrowserHarness() {
      const form = useForm<UpstreamEditorValues>({ defaultValues: valuesFromRecord(mixedRecord) });
      const [modelsYamlDraft, setModelsYamlDraft] = useState<ModelsYamlDraft | null>(null);
      return (
        <FormProvider {...form}>
          <UpstreamWorkspace
            editLevel="full"
            discovered={[]}
            modelsYamlDraft={modelsYamlDraft}
            modelsLoading={false}
            modelsError={null}
            onModelsYamlDraftChange={setModelsYamlDraft}
            onRefreshModels={vi.fn()}
            record={mixedRecord}
          />
        </FormProvider>
      );
    }

    const router = createBrowserRouter([{ path: '/editor', element: <BrowserHarness /> }]);
    const view = renderInApp(<RouterProvider router={router} />);
    const observer = new MutationObserver(() => {
      const input = document.querySelector<HTMLInputElement>('input.font-mono');
      if (input) renderedIds.push(`${window.location.search}=>${input.value}`);
    });
    observer.observe(view.container, { attributes: true, childList: true, subtree: true });

    try {
      expect((screen.getByRole('textbox', { name: models('upstreamId') }) as HTMLInputElement).value).toBe('chat');
      expect(screen.queryByRole('combobox', { name: models('rerankProtocol') })).toBeNull();
      expect(screen.queryByText(models('noPricingEntries'))).toBeNull();

      act(() => {
        const currentState = (window.history.state ?? { idx: 0 }) as { idx?: number };
        window.history.pushState(
          { ...currentState, idx: (currentState.idx ?? 0) + 1, key: 'rank' },
          '',
          '/editor?tab=models&model=rank',
        );
        window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
      });

      expect(window.location.search).toBe('?tab=models&model=rank');
      expect((screen.getByRole('textbox', { name: models('upstreamId') }) as HTMLInputElement).value).toBe('rank');
      expect(screen.getByRole('combobox', { name: models('rerankProtocol') }).textContent).toBe(
        i18n.t('models.editor.rerankProtocols.cohere-v2'),
      );
      expect(screen.getByText(models('noPricingEntries'))).toBeTruthy();

      act(() => {
        window.history.replaceState({ idx: 0, key: 'chat' }, '', '/editor?tab=models&model=chat');
        window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
      });
      expect((screen.getByRole('textbox', { name: models('upstreamId') }) as HTMLInputElement).value).toBe('chat');
      expect(screen.queryByRole('combobox', { name: models('rerankProtocol') })).toBeNull();
      expect(screen.queryByText(models('noPricingEntries'))).toBeNull();

      act(() => {
        window.history.replaceState({ idx: 1, key: 'rank' }, '', '/editor?tab=models&model=rank');
        window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
      });
      expect((screen.getByRole('textbox', { name: models('upstreamId') }) as HTMLInputElement).value).toBe('rank');
      expect(screen.getByRole('combobox', { name: models('rerankProtocol') }).textContent).toBe(
        i18n.t('models.editor.rerankProtocols.cohere-v2'),
      );
      expect(screen.getByText(models('noPricingEntries'))).toBeTruthy();
      expect(renderedIds.filter(entry => entry === '?tab=models&model=rank=>chat')).toEqual([]);
    } finally {
      observer.disconnect();
      view.unmount();
      router.dispose();
      window.history.replaceState(null, '', initialHref);
    }
  });
});
