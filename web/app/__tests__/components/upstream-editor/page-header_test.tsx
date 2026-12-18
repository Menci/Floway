import { fireEvent, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { useFormContext } from 'react-hook-form';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

import type { UpstreamEditorLoaderData, UpstreamEditorValues } from '../../../src/components/upstream-editor/data';
import { UpstreamEditorPage } from '../../../src/components/upstream-editor/page';
import { i18n } from '../../../src/i18n';
import { upstreamRecord } from '../../api/upstream-fixture';
import { stubMatchMedia } from '@floway-dev/web-lib/testing';
import { OutcomeToastProvider, PageHeaderHostContext } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubMatchMedia(() => false);

vi.mock('../../../src/components/upstream-editor/config-sidebar', () => ({
  UpstreamConfigSidebar: () => {
    const { setValue } = useFormContext<UpstreamEditorValues>();
    return <button onClick={() => setValue('name', 'Renamed', { shouldDirty: true })} type="button">Edit name</button>;
  },
}));

vi.mock('../../../src/components/upstream-editor/workspace', () => ({
  UpstreamWorkspace: () => null,
}));

const savedRecord = upstreamRecord('up_openai', {
  name: 'Primary OpenAI',
  kind: 'custom',
  config: {
    baseUrl: 'https://api.example.com',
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

const renderWithHeaderHost = (data: UpstreamEditorLoaderData) => {
  function Shell() {
    const [host, setHost] = useState<HTMLDivElement | null>(null);
    return (
      <OutcomeToastProvider>
        <PageHeaderHostContext.Provider value={{ host }}>
          <div data-testid="header-host" ref={setHost} />
          <UpstreamEditorPage data={data} />
        </PageHeaderHostContext.Provider>
      </OutcomeToastProvider>
    );
  }

  const router = createMemoryRouter([
    { path: '/editor', element: <Shell /> },
    { path: '/dashboard/providers/upstreams', element: <div>Upstreams list</div> },
  ], { initialEntries: ['/editor'] });
  return renderInApp(<RouterProvider router={router} />);
};

const baseLoaderData = {
  discovered: null,
  editLevel: 'full' as const,
  proxies: [],
  runtime: { kind: 'node' as const, runtimeLocation: 'TEST' },
};

describe('upstream editor pinned breadcrumb header', () => {
  it('projects the breadcrumb trail and desktop save action into PageHeaderHostContext in edit mode', () => {
    renderWithHeaderHost({ ...baseLoaderData, mode: 'edit', record: savedRecord });

    const headerHost = screen.getByTestId('header-host');
    const nav = within(headerHost).getByRole('navigation', { name: i18n.t('upstreams.breadcrumbLabel') });
    const backLink = within(nav).getByRole('link', { name: i18n.t('upstreams.title') });
    expect(backLink.getAttribute('href')).toBe('/dashboard/providers/upstreams');
    expect(within(nav).getByRole('heading', { level: 1, name: 'Primary OpenAI' })).toBeTruthy();

    const save = within(headerHost).getByRole<HTMLButtonElement>('button', { name: i18n.t('upstreams.editor.actions.save') });
    expect(save.disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Edit name' }));
    expect(save.disabled).toBe(false);
    expect(within(headerHost).getByText(i18n.t('upstreams.editor.unsaved'))).toBeTruthy();
  });

  it('uses distinct breadcrumb leaf titles for create and copy routes', () => {
    const newView = renderWithHeaderHost({
      ...baseLoaderData,
      mode: 'create',
      origin: 'new',
      record: { ...savedRecord, id: '' },
    });
    expect(
      within(newView.getByTestId('header-host')).getByRole('heading', { level: 1, name: i18n.t('upstreams.editor.documentTitleNew') }),
    ).toBeTruthy();
    newView.unmount();

    const copyView = renderWithHeaderHost({
      ...baseLoaderData,
      mode: 'create',
      origin: 'copy',
      record: { ...savedRecord, id: '' },
    });
    expect(
      within(copyView.getByTestId('header-host')).getByRole('heading', { level: 1, name: i18n.t('upstreams.editor.documentTitleCopy') }),
    ).toBeTruthy();
  });
});
