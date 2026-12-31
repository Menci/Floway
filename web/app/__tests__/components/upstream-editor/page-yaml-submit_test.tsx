import { fireEvent, screen, waitFor } from '@testing-library/react';
import { forwardRef } from 'react';
import type { PropsWithChildren } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { UpstreamEditorPage } from '../../../src/components/upstream-editor/page';
import { i18n } from '../../../src/i18n';
import { upstreamRecord } from '../../api/upstream-fixture';
import { stubMatchMedia } from '@floway-dev/web-lib/testing';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

// The two-column editor. happy-dom measures width queries against its 1024px
// window, which is the single-column layout page-sectioned_test.tsx covers.
stubMatchMedia(() => false);

const apiMocks = vi.hoisted(() => ({
  patch: vi.fn(),
}));

vi.mock('../../../src/api/client', () => ({
  api: {
    api: {
      upstreams: {
        ':id': {
          $patch: apiMocks.patch,
        },
      },
    },
  },
  callApi: (operation: () => unknown) => operation(),
}));

vi.mock('../../../src/components/upstream-editor/config-sidebar', () => ({
  UpstreamConfigSidebar: () => null,
}));

vi.mock('../../../src/components/upstream-editor/models-yaml-editor', () => ({
  default: ({ onChange, value }: { onChange: (value: string) => void; value: string }) => (
    <textarea aria-label="YAML models" onChange={event => onChange(event.target.value)} value={value} />
  ),
}));

vi.mock('@floway-dev/web-ui', async importOriginal => ({
  ...(await importOriginal<typeof import('@floway-dev/web-ui')>()),
  ScrollArea: forwardRef<HTMLDivElement, PropsWithChildren>(({ children }, ref) => <div ref={ref}>{children}</div>),
}));

const model = (id: string) => ({
  upstreamModelId: id,
  publicModelId: id,
  display_name: id,
  kind: 'generation' as const,
  endpoints: { openaiResponses: {} },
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
  manual_models: [model('model-a')],
  state: null,
});

const replacementYaml = '- upstreamModelId: replacement\n  publicModelId: replacement\n  kind: generation\n  endpoints:\n    openaiResponses: {}\n';

const renderPage = (entry = '/editor?view=yaml') => {
  const router = createMemoryRouter([{
    path: '/editor',
    element: <OutcomeToastProvider><UpstreamEditorPage data={{
      discovered: null,
      mode: 'edit',
      editLevel: 'full',
      proxies: [],
      record,
      runtime: { kind: 'node', runtimeLocation: 'test' },
    }} /></OutcomeToastProvider>,
  }], { initialEntries: [entry] });
  renderInApp(<RouterProvider router={router} />);
  return router;
};

describe('upstream editor YAML submission', () => {
  beforeEach(() => vi.clearAllMocks());

  it('enables the page save action and submits the YAML draft', async () => {
    const saved = {
      ...record,
      manual_models: [model('replacement')],
    };
    apiMocks.patch.mockResolvedValue({ data: saved, error: null });
    renderPage();

    const save = screen.getByRole('button', { name: i18n.t('ui.save') }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(await screen.findByLabelText('YAML models'), { target: { value: replacementYaml } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);

    await waitFor(() => expect(apiMocks.patch).toHaveBeenCalledWith({
      json: expect.objectContaining({
        manual_models: [expect.objectContaining({ upstreamModelId: 'replacement' })],
      }),
      param: { id: record.id },
    }));
  });

  it('preloads YAML on in-page reveal without flashing a spinner and preserves unsaved YAML drafts across tab switches', async () => {
    const router = renderPage('/editor');
    expect(screen.queryByRole('progressbar')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: i18n.t('models.editor.editAsYaml') }));
    expect(screen.queryByRole('progressbar')).toBeNull();

    const yamlEditor = await screen.findByLabelText('YAML models') as HTMLTextAreaElement;
    expect(router.state.location.search).toBe('?view=yaml');
    fireEvent.change(yamlEditor, { target: { value: replacementYaml } });

    fireEvent.click(screen.getByRole('tab', { name: i18n.t('upstreams.editor.tabs.options') }));
    expect(router.state.location.search).toBe('?view=yaml&tab=options');
    expect((screen.getByRole('button', { name: i18n.t('ui.save') }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole('tab', { name: i18n.t('upstreams.editor.tabs.models') }));
    expect(router.state.location.search).toBe('?view=yaml');
    expect((screen.getByLabelText('YAML models') as HTMLTextAreaElement).value).toBe(replacementYaml);
  });
});
