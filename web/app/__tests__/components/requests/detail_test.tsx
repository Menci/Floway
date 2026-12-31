import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { RequestDetailPanel } from '../../../src/components/requests/detail';
import {
  localViewClient,
  type LoadedRecordDetail,
} from '../../../src/components/requests/record-detail-client';
import {
  createCachedRecordEntry,
  loadedRecord,
  renderViewFromEntry,
  type RenderedViewResult,
} from '../../../src/components/requests/record-detail-engine';
import { i18n } from '../../../src/i18n';
import type { DumpRecord } from '@floway-dev/gateway-contracts';
import BodyEditor from '@floway-dev/web-ui/body-editor';
import { renderInApp } from '@floway-dev/web-winui/testing';

const createInlineRecordDetail = (...args: Parameters<typeof createCachedRecordEntry>): LoadedRecordDetail => {
  const entry = createCachedRecordEntry(...args);
  return { ...loadedRecord(entry), editor: BodyEditor, recordError: null, client: localViewClient(() => entry) };
};

const bodyEditorMounts = vi.fn();

vi.mock('@floway-dev/web-ui/body-editor', () => ({
  default: function MockBodyEditor({ loading, text, toolbarStart }: { loading?: boolean; text: string; toolbarStart?: ReactNode }) {
    useEffect(() => {
      bodyEditorMounts();
    }, []);
    return <>{toolbarStart}<pre data-loading={loading ? 'true' : 'false'} data-testid="body-content">{text}</pre></>;
  },
}));

const record: DumpRecord = {
  meta: { id: 'detail', method: 'POST', path: '/v1/chat/completions', startedAt: 0, completedAt: 1, status: 200, upstream: null, model: 'm', inputTokens: null, outputTokens: null, requestBytes: 0, responseBytes: 0, durationMs: 1, error: null },
  request: { method: 'POST', path: '/v1/chat/completions', headers: [], body: { encoding: 'utf8', data: '{"client":"large request"}' } },
  response: { status: 200, headers: [], body: { type: 'stream', events: [] } },
  capture: { exchanges: [{ upstreamId: 'u', request: { url: 'https://upstream.test', method: 'POST', headers: [], body: { encoding: 'utf8', data: '{"upstream":"translated request"}' } }, response: { status: 200, headers: [], body: { encoding: 'utf8', data: 'data: {broken\n' }, complete: false, error: null }, error: null }], response: { body: { encoding: 'utf8', data: 'data: downstream\n' }, complete: true, error: null } },
};

describe('request detail navigation', () => {
  it('opens each body directly and preserves malformed raw response text', async () => {
    const detail = createInlineRecordDetail(record, { result: { content: 'parsed response' }, truncated: true, error: null }, null);
    renderInApp(<RequestDetailPanel detail={detail} recordId="detail" retainLastRecord={false} />);
    expect((await screen.findByTestId('body-content')).textContent).toContain('parsed response');
    expect(screen.queryByText('large request')).toBeNull();
    fireEvent.click(screen.getByRole('combobox', { name: 'Request details' }));
    fireEvent.click(screen.getByRole('option', { name: 'Client request' }));
    expect((await screen.findByTestId('body-content')).textContent).toContain('large request');
    fireEvent.click(screen.getByRole('combobox', { name: 'Request details' }));
    fireEvent.click(screen.getByRole('option', { name: 'Upstream response' }));
    expect((await screen.findByTestId('body-content')).textContent).toContain('data: {broken\n');
    fireEvent.click(screen.getByRole('button', { name: 'Issues (1)' }));
    expect(screen.getByText(i18n.t('requests.partialCapture'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Request details' }));
    fireEvent.click(screen.getByRole('option', { name: 'Upstream request' }));
    expect((await screen.findByTestId('body-content')).textContent).toContain('translated request');
    fireEvent.click(screen.getByRole('combobox', { name: 'Request details' }));
    fireEvent.click(screen.getByRole('option', { name: 'Client response' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Response body view' }));
    fireEvent.click(screen.getByRole('option', { name: 'Raw bytes' }));
    expect((await screen.findByTestId('body-content')).textContent).toBe('data: downstream\n');
  });
});

it('switches upstream attempts without showing the last attempt’s payload', async () => {
  const multiple = {
    ...record, capture: {
      ...record.capture!, exchanges: [
        { ...record.capture!.exchanges[0]!, request: { ...record.capture!.exchanges[0]!.request, body: { encoding: 'utf8' as const, data: 'first attempt' } } },
        { ...record.capture!.exchanges[0]!, request: { ...record.capture!.exchanges[0]!.request, body: { encoding: 'utf8' as const, data: 'second attempt' } } },
      ],
    },
  };
  renderInApp(<RequestDetailPanel detail={createInlineRecordDetail(multiple, null, null)} recordId="detail" retainLastRecord={false} />);
  fireEvent.click(screen.getByRole('combobox', { name: 'Request details' }));
  fireEvent.click(screen.getByRole('option', { name: 'Upstream request' }));
  expect((await screen.findByTestId('body-content')).textContent).toContain('second attempt');
  fireEvent.click(screen.getByRole('combobox', { name: 'Upstream call' }));
  fireEvent.click(screen.getAllByRole('option')[0]!);
  expect((await screen.findByTestId('body-content')).textContent).toContain('first attempt');
});

it('keeps translated metadata off earlier attempts that failed before receiving headers', () => {
  const attempt = { ...record.capture!.exchanges[0]!, response: null };
  const upstream = { status: 429, headers: [['x-attempt', 'final']] as Array<[string, string]>, body: record.response.body };
  const entry = createCachedRecordEntry({
    ...record,
    capture: { exchanges: [{ ...attempt, error: 'Failed' }, attempt] },
    response: { ...record.response, upstream },
  }, null, null);
  expect(entry.summary.exchanges).toMatchObject([
    { status: null, responseHeaders: [], response: { bodyType: 'none' } },
    { status: 429, responseHeaders: upstream.headers, response: { bodyType: 'stream' } },
  ]);
});

describe('request details dialog metadata and localized errors', () => {
  it('shows localized upstream type and monospace upstream ID when upstream metadata is present', () => {
    const withUpstream: DumpRecord = {
      ...record,
      meta: {
        ...record.meta,
        upstream: { id: 'up-chatgpt-1', name: 'ChatGPT Prod', kind: 'chatgpt', hue: 120 },
      },
    };
    renderInApp(<RequestDetailPanel detail={createInlineRecordDetail(withUpstream, null, null)} recordId="detail" retainLastRecord={false} />);

    fireEvent.click(screen.getByRole('button', { name: i18n.t('requests.metadata') }));
    expect(screen.getByText(i18n.t('requests.upstreamKind'))).toBeTruthy();
    expect(screen.getByText(i18n.t('upstreamVendors.chatgpt.kind.label'))).toBeTruthy();
    expect(screen.getByText(i18n.t('requests.upstreamId'))).toBeTruthy();
    const idNode = screen.getByText('up-chatgpt-1');
    expect(idNode.className).toContain('font-mono');
  });

  it('omits upstream metadata rows when the record has no upstream and localizes meta errors', () => {
    const errored: DumpRecord = {
      ...record,
      meta: {
        ...record.meta,
        status: null,
        error: { kind: 'upstream' },
      },
    };
    renderInApp(<RequestDetailPanel detail={createInlineRecordDetail(errored, null, null)} recordId="detail" retainLastRecord={false} />);

    fireEvent.click(screen.getByRole('button', { name: i18n.t('requests.diagnostics', { count: '1' }) }));
    expect(screen.queryByText(i18n.t('requests.upstreamKind'))).toBeNull();
    expect(screen.queryByText(i18n.t('requests.upstreamId'))).toBeNull();
    expect(screen.getByText(i18n.t('requests.errors.upstream'))).toBeTruthy();
    expect(screen.queryByText('upstream error')).toBeNull();
  });

  it('surfaces clientDisconnected as a diagnostic banner in details', () => {
    const disconnected: DumpRecord = {
      ...record,
      meta: {
        ...record.meta,
        status: 200,
        error: null,
        clientDisconnected: true,
      },
    };
    renderInApp(<RequestDetailPanel detail={createInlineRecordDetail(disconnected, null, null)} recordId="detail" retainLastRecord={false} />);

    fireEvent.click(screen.getByRole('button', { name: i18n.t('requests.diagnostics', { count: '1' }) }));
    expect(screen.getByText(i18n.t('requests.clientDisconnected'))).toBeTruthy();
  });

  it('reuses the BodyEditor instance while resetting source and view when switching records', async () => {
    bodyEditorMounts.mockClear();
    const secondRecord: DumpRecord = {
      ...record,
      meta: { ...record.meta, id: 'detail-2' },
      request: { ...record.request, body: { encoding: 'utf8', data: '{"client":"second request"}' } },
      response: { status: 200, headers: [], body: { type: 'bytes', body: { encoding: 'utf8', data: '{"ok":"second response"}' } } },
    };

    const view = renderInApp(
      <RequestDetailPanel
        detail={createInlineRecordDetail(record, { result: { content: 'first response' }, truncated: false, error: null }, null)}
        recordId="detail"
        retainLastRecord={false}
      />,
    );
    expect((await screen.findByTestId('body-content')).textContent).toContain('first response');
    expect(bodyEditorMounts).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('combobox', { name: 'Request details' }));
    fireEvent.click(screen.getByRole('option', { name: 'Client request' }));
    expect((await screen.findByTestId('body-content')).textContent).toContain('large request');

    view.rerender(
      <RequestDetailPanel
        detail={createInlineRecordDetail(secondRecord, null, null)}
        recordId="detail-2"
        retainLastRecord={false}
      />,
    );

    expect((await screen.findByTestId('body-content')).textContent).toContain('second response');
    expect(screen.getByRole('combobox', { name: 'Request details' }).textContent).toContain('Client response');
    expect(bodyEditorMounts).toHaveBeenCalledTimes(1);
  });

  it('keeps the most recent view when an earlier worker request finishes late', async () => {
    const detail = createInlineRecordDetail(record, null, null);
    const slow = Promise.withResolvers<RenderedViewResult>();
    const client = {
      ...detail.client!,
      renderView: vi.fn(detail.client!.renderView).mockReturnValueOnce(slow.promise),
    };
    renderInApp(<RequestDetailPanel detail={{ ...detail, client }} recordId="detail" retainLastRecord={false} />);
    await screen.findByTestId('body-content');
    for (const name of ['Client request', 'Upstream request']) {
      fireEvent.click(screen.getByRole('combobox', { name: 'Request details' }));
      fireEvent.click(screen.getByRole('option', { name }));
    }
    expect(client.renderView).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('body-content').textContent).toContain('translated request');
    await act(async () => slow.resolve({ text: 'old view', isJson: false, decodeError: null }));
    expect(screen.getByTestId('body-content').textContent).toContain('translated request');
    expect(screen.getByTestId('body-content').getAttribute('data-loading')).toBe('false');
  });

  it('keeps BodyEditor mounted while async worker views format and caches repeat tab visits', async () => {
    bodyEditorMounts.mockClear();
    const entry = createCachedRecordEntry(record, { result: { content: 'initial response' }, truncated: false, error: null }, null);
    const initialView = renderViewFromEntry(entry, 'response', 0, 'collected');

    let resolveRequestView!: (result: RenderedViewResult) => void;
    const renderView = vi.fn(() => new Promise<RenderedViewResult>(resolve => {
      resolveRequestView = resolve;
    }));
    const asyncDetail: LoadedRecordDetail = {
      editor: BodyEditor,
      summary: entry.summary,
      initialView,
      recordError: null,
      client: {
        renderView,
        renderEvents: vi.fn(),
        exportRecord: vi.fn(),
      },
    };

    renderInApp(<RequestDetailPanel detail={asyncDetail} recordId="detail" retainLastRecord={false} />);
    expect((await screen.findByTestId('body-content')).textContent).toContain('initial response');
    expect(bodyEditorMounts).toHaveBeenCalledTimes(1);
    expect(renderView).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('combobox', { name: 'Request details' }));
    fireEvent.click(screen.getByRole('option', { name: 'Client request' }));
    await waitFor(() => expect(renderView).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('body-content').getAttribute('data-loading')).toBe('true');
    expect(screen.getByTestId('body-content').textContent).toContain('initial response');
    expect(screen.getByRole('combobox', { name: 'Request details' }).textContent).toContain('Client response');
    expect(bodyEditorMounts).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRequestView(renderViewFromEntry(entry, 'request', 0, 'collected'));
    });
    await waitFor(() => expect(screen.getByTestId('body-content').textContent).toContain('large request'));
    expect(screen.getByTestId('body-content').getAttribute('data-loading')).toBe('false');

    // Switching away and back hits the per-record cache without invoking the worker again.
    fireEvent.click(screen.getByRole('combobox', { name: 'Request details' }));
    fireEvent.click(screen.getByRole('option', { name: 'Client response' }));
    expect(screen.getByTestId('body-content').textContent).toContain('initial response');
    fireEvent.click(screen.getByRole('combobox', { name: 'Request details' }));
    fireEvent.click(screen.getByRole('option', { name: 'Client request' }));
    expect(screen.getByTestId('body-content').textContent).toContain('large request');
    expect(renderView).toHaveBeenCalledTimes(1);
    expect(bodyEditorMounts).toHaveBeenCalledTimes(1);
  });
});
