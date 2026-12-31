import { createElement, Suspense } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FormProvider, useForm } from 'react-hook-form';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { valuesFromRecord, type UpstreamEditorValues } from '../../src/components/upstream-editor/data';
import { UpstreamWorkspace } from '../../src/components/upstream-editor/workspace';
import { i18nReady } from '../../src/i18n';
import { clientLoader } from '../../src/routes/dashboard-providers-upstreams-edit';
import { upstreamWebRegistry } from '../../src/upstreams';

const mocks = vi.hoisted(() => ({ get: vi.fn(), listModels: vi.fn(), loadAux: vi.fn(), yamlMounts: vi.fn() }));

vi.mock('../../src/routes/guards', () => ({ requireDashboardUser: vi.fn() }));
vi.mock('../../src/components/upstream-editor/models-yaml-editor', () => ({
  default: ({ value }: { onChange: (value: string) => void; value: string }) => {
    mocks.yamlMounts(value);
    return createElement('textarea', { 'aria-label': 'YAML models', defaultValue: value });
  },
}));
vi.mock('../../src/api/client', () => ({
  api: {
    api: {
      plugins: { 'web-runtime': { $get: () => ({ data: { plugins: [] }, error: null }) } },
      upstreams: { ':id': { $get: mocks.get, 'list-models': { $post: mocks.listModels } } },
    },
  },
  callApi: (operation: () => unknown) => operation(),
}));
vi.mock('../../src/components/upstream-editor/data', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/components/upstream-editor/data')>(),
  loadEditorAux: mocks.loadAux,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.get.mockResolvedValue({
    data: {
      id: 'up_saved',
      editLevel: 'full',
      modelsCache: { fetchedAt: 100, lastError: null, modelCount: 2 },
      cachedModels: [{ upstreamModelId: 'cached-model', publicModelId: 'cached-model', kind: 'generation', endpoints: { openaiResponses: {} } }],
    }, error: null,
  });
  mocks.loadAux.mockResolvedValue({ proxies: [], runtime: { kind: 'node', runtimeLocation: 'TEST' } });
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('opening a saved upstream reads cached model rows without fetching models', async () => {
  const loaded = await clientLoader({ params: { id: 'up_saved' }, request: new Request('http://localhost/dashboard/providers/upstreams/up_saved') } as Parameters<typeof clientLoader>[0]);
  expect(loaded.record.modelsCache).toEqual({ fetchedAt: 100, lastError: null, modelCount: 2 });
  expect(loaded.discovered?.map(model => model.upstreamModelId)).toEqual(['cached-model']);
  expect(mocks.get).toHaveBeenCalledTimes(1);
  expect(mocks.listModels).not.toHaveBeenCalled();
});

test('clientLoader preloads the built-in upstream editor section and preloadEditor data so initial render does not suspend', async () => {
  await i18nReady;
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ providers: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  mocks.get.mockResolvedValue({
    data: {
      id: 'up_custom',
      kind: 'custom',
      editLevel: 'full',
      modelsCache: { fetchedAt: 100, lastError: null, modelCount: 0 },
      cachedModels: [],
    }, error: null,
  });

  await clientLoader({ params: { id: 'up_custom' }, request: new Request('http://localhost/dashboard/providers/upstreams/up_custom') } as Parameters<typeof clientLoader>[0]);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const ApiPaths = upstreamWebRegistry.get('custom').ApiPathsSection!;
  const Harness = () => {
    const form = useForm<Record<string, unknown>>({ defaultValues: { config: { endpoints: {}, pathOverrides: {} } } });
    return createElement(FormProvider, { ...form, children: createElement(ApiPaths, { readOnly: true }) });
  };
  // Rendering the preloaded section inside Suspense must not suspend on first
  // paint (which would emit the fallback spinner instead of the section UI).
  const html = renderToStaticMarkup(
    createElement(
      Suspense,
      { fallback: createElement('div', null, 'FALLBACK_SPINNER') },
      createElement(Harness),
    ),
  );
  expect(html).not.toContain('FALLBACK_SPINNER');
});

test('clientLoader preloads the YAML models editor on ?view=yaml so first paint renders YAML without a loading spinner', async () => {
  await i18nReady;
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ providers: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  mocks.get.mockResolvedValue({
    data: {
      id: 'up_custom',
      name: 'Custom',
      kind: 'custom',
      enabled: true,
      usage_refresh_interval_minutes: 0,
      sort_order: 0,
      created_at: '',
      updated_at: '',
      option_overrides: {},
      option_defaults: null,
      disabled_public_model_ids: [],
      proxy_fallback_list: [],
      model_prefix: null,
      hue: 180,
      editLevel: 'full',
      config: {
        baseUrl: 'https://example.com',
        apiKey: '',
        endpoints: { openaiResponses: {} },
        ingressHeadersRules: [],
        modelsFetch: { enabled: false, authStyle: 'bearer' },
        openaiResponsesRetentionSeconds: 0,
        openaiResponsesWebSocket: false,
      },
      manual_models: [{
        upstreamModelId: 'model-a',
        publicModelId: 'model-a',
        kind: 'generation',
        endpoints: { openaiResponses: {} },
      }],
      state: null,
      modelsCache: { fetchedAt: 100, lastError: null, modelCount: 0 },
      cachedModels: [],
    },
    error: null,
  });

  const loaded = await clientLoader({
    params: { id: 'up_custom' },
    request: new Request('http://localhost/dashboard/providers/upstreams/up_custom?view=yaml'),
  } as Parameters<typeof clientLoader>[0]);

  const WorkspaceFirstPaint = () => {
    const form = useForm({ defaultValues: valuesFromRecord(loaded.record) });
    return createElement(
      MemoryRouter,
      { initialEntries: ['/dashboard/providers/upstreams/up_custom?view=yaml'] },
      createElement<Parameters<typeof FormProvider<UpstreamEditorValues>>[0]>(
        FormProvider,
        {
          ...form,
          children: createElement(UpstreamWorkspace, {
            discovered: loaded.discovered ?? [],
            editLevel: loaded.editLevel,
            modelsError: null,
            modelsLoading: false,
            modelsYamlDraft: null,
            onModelsYamlDraftChange: vi.fn(),
            onRefreshModels: vi.fn(),
            record: loaded.record,
          }),
        },
      ),
    );
  };

  const html = renderToStaticMarkup(createElement(WorkspaceFirstPaint));
  expect(mocks.yamlMounts).toHaveBeenCalledTimes(1);
  expect(html).toContain('YAML models');
  expect(html).not.toContain('role="progressbar"');
});
