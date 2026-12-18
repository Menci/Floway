import { FormProvider, useForm } from 'react-hook-form';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

import type { UpstreamEditorValues } from '../../../src/components/upstream-editor/data';
import { valuesFromRecord } from '../../../src/components/upstream-editor/data';
import { UpstreamWorkspace } from '../../../src/components/upstream-editor/workspace';
import { upstreamRecord } from '../../api/upstream-fixture';
import { renderInApp } from '@floway-dev/web-winui/testing';

vi.mock('../../../src/components/upstream-editor/models-yaml-editor', () => ({
  default: () => null,
}));

const record = upstreamRecord('up_err', {
  name: 'Error upstream',
  kind: 'custom',
  config: {
    baseUrl: 'https://example.com',
    apiKey: '',
    endpoints: { openaiResponses: {} },
    ingressHeadersRules: [],
    modelsFetch: { enabled: true, authStyle: 'bearer' },
    openaiResponsesRetentionSeconds: 0,
    openaiResponsesWebSocket: false,
  },
  manual_models: [],
  state: null,
});

function Harness() {
  const form = useForm<UpstreamEditorValues>({ defaultValues: valuesFromRecord(record) });
  return (
    <MemoryRouter initialEntries={['/?tab=models']}>
      <FormProvider {...form}>
        <UpstreamWorkspace
          discovered={[]}
          editLevel="full"
          modelsError={{
            message: 'Upstream returned 502',
            upstreamResponse: {
              status: 502,
              headers: [['content-type', 'text/plain']],
              body: 'Bad gateway\n'.repeat(30),
            },
          }}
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

describe('UpstreamWorkspace model fetch error response', () => {
  it('wraps the upstream error response body in a ScrollArea host', () => {
    const { container } = renderInApp(<Harness />);
    const pre = container.querySelector('pre');
    expect(pre).not.toBeNull();
    expect(pre!.textContent).toContain('HTTP 502');
    expect(pre!.closest('.floway-scroll-area')).not.toBeNull();
  });
});
