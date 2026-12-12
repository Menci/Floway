import { fireEvent, screen, waitFor } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { UpstreamEditorValues } from '../../../src/components/upstream-editor/data';
import { valuesFromRecord } from '../../../src/components/upstream-editor/data';
import { UpstreamKindConfigSection } from '../../../src/components/upstream-editor/upstream-kind-config';
import { i18n } from '../../../src/i18n';
import { primeDefaultSession } from '../../test-session';
import { currentUsage, kimiCodeRecord } from '../upstreams/kimi-code-fixture';
import { renderInApp } from '@floway-dev/web-winui/testing';

let usageRequests: unknown[];

beforeEach(() => {
  primeDefaultSession();
  usageRequests = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path !== '/api/upstreams/kimi-code/usage') throw new Error(`Unexpected request to ${path}`);
    usageRequests.push(JSON.parse(String(init?.body)));
    return Response.json({ observation: { fetchedAt: 2000, data: currentUsage }, account: null, accountError: null });
  }));
});

afterEach(() => { vi.unstubAllGlobals(); });

const Harness = ({ readOnly = false }: { readOnly?: boolean }) => {
  const record = kimiCodeRecord();
  if (readOnly) record.config = { region: 'china', apiKeySet: true };
  const form = useForm<UpstreamEditorValues>({ defaultValues: valuesFromRecord(record) });
  return <FormProvider {...form}><UpstreamKindConfigSection readOnly={readOnly} record={record} onPatch={() => {}} /></FormProvider>;
};

test('quota refresh uses the edited region and API key', async () => {
  renderInApp(<Harness />);
  fireEvent.click(screen.getByRole('radio', { name: i18n.t('upstreams.editor.kimiCode.regions.overseas') }));
  fireEvent.change(screen.getByLabelText(i18n.t('upstreams.editor.fields.apiKey')), { target: { value: 'sk-kimi-fake-replacement' } });
  expect(screen.queryAllByRole('progressbar')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('upstreams.editor.kimiCode.usage.load') }));
  await waitFor(() => expect(usageRequests).toHaveLength(1));
  expect(usageRequests[0]).toEqual({
    record: expect.objectContaining({ config: { region: 'overseas', apiKey: 'sk-kimi-fake-replacement' } }),
  });
});
