import { fireEvent, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { beforeEach, expect, test, vi } from 'vitest';

import type { UpstreamEditorValues } from '../../../src/components/upstream-editor/data';
import { valuesFromRecord } from '../../../src/components/upstream-editor/data';
import { UpstreamKindConfigSection } from '../../../src/components/upstream-editor/upstream-kind-config';
import { i18n } from '../../../src/i18n';
import { primeDefaultSession } from '../../test-session';
import { currentUsage, kimiCodeRecord } from '../upstreams/kimi-code-fixture';
import { renderInApp } from '@floway-dev/web-winui/testing';

const mocks = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('../../../src/api/client', () => ({
  api: { api: { upstreams: { 'kimi-code': { usage: { $post: mocks.refresh } } } } },
  callApi: (operation: () => unknown) => operation(),
}));

beforeEach(() => { primeDefaultSession(); mocks.refresh.mockReset(); });

const Harness = ({ readOnly = false }: { readOnly?: boolean }) => {
  const record = kimiCodeRecord();
  if (readOnly) record.config = { region: 'china', apiKeySet: true };
  const form = useForm<UpstreamEditorValues>({ defaultValues: valuesFromRecord(record) });
  return <FormProvider {...form}><UpstreamKindConfigSection readOnly={readOnly} record={record} onPatch={() => {}} /></FormProvider>;
};

test('quota refresh uses the edited region and API key', async () => {
  mocks.refresh.mockResolvedValue({ data: { observation: { fetchedAt: 2000, data: currentUsage }, account: null, accountError: null }, error: null });
  renderInApp(<Harness />);
  fireEvent.click(screen.getByRole('radio', { name: i18n.t('upstreams.editor.kimiCode.regions.overseas') }));
  fireEvent.change(screen.getByLabelText(i18n.t('upstreams.editor.fields.apiKey')), { target: { value: 'sk-kimi-fake-replacement' } });
  expect(screen.queryAllByRole('progressbar')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('upstreams.editor.kimiCode.usage.load') }));
  expect(mocks.refresh).toHaveBeenCalledWith(expect.objectContaining({ json: { record: expect.objectContaining({ config: { region: 'overseas', apiKey: 'sk-kimi-fake-replacement' } }) } }), expect.anything());
});
