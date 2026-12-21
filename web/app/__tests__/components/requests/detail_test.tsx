import { fireEvent, screen } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { RequestDetailPanel } from '../../../src/components/requests/detail';
import { i18n } from '../../../src/i18n';
import type { DumpRecord } from '@floway-dev/gateway-contracts';
import { renderInApp } from '@floway-dev/web-winui/testing';

const bodyEditorMounts = vi.fn();

vi.mock('@floway-dev/web-ui/body-editor', () => ({
  default: function MockBodyEditor({ text, toolbarStart }: { text: string; toolbarStart?: ReactNode }) {
    useEffect(() => {
      bodyEditorMounts();
    }, []);
    return <>{toolbarStart}<pre data-testid="body-content">{text}</pre></>;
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
    renderInApp(<RequestDetailPanel record={record} recordId="detail" error={null} collected={{ result: { content: 'parsed response' }, truncated: true, error: null }} upstreamCollected={null} retainLastRecord={false} />);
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
  renderInApp(<RequestDetailPanel record={multiple} recordId="detail" error={null} collected={null} upstreamCollected={null} retainLastRecord={false} />);
  fireEvent.click(screen.getByRole('combobox', { name: 'Request details' }));
  fireEvent.click(screen.getByRole('option', { name: 'Upstream request' }));
  expect((await screen.findByTestId('body-content')).textContent).toContain('second attempt');
  fireEvent.click(screen.getByRole('combobox', { name: 'Upstream call' }));
  fireEvent.click(screen.getAllByRole('option')[0]!);
  expect((await screen.findByTestId('body-content')).textContent).toContain('first attempt');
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
    renderInApp(<RequestDetailPanel record={withUpstream} recordId="detail" error={null} collected={null} upstreamCollected={null} retainLastRecord={false} />);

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
    renderInApp(<RequestDetailPanel record={errored} recordId="detail" error={null} collected={null} upstreamCollected={null} retainLastRecord={false} />);

    fireEvent.click(screen.getByRole('button', { name: i18n.t('requests.diagnostics', { count: '1' }) }));
    expect(screen.queryByText(i18n.t('requests.upstreamKind'))).toBeNull();
    expect(screen.queryByText(i18n.t('requests.upstreamId'))).toBeNull();
    expect(screen.getByText(i18n.t('requests.errors.upstream'))).toBeTruthy();
    expect(screen.queryByText('upstream error')).toBeNull();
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
        record={record}
        recordId="detail"
        error={null}
        collected={{ result: { content: 'first response' }, truncated: false, error: null }}
        upstreamCollected={null}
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
        record={secondRecord}
        recordId="detail-2"
        error={null}
        collected={null}
        upstreamCollected={null}
        retainLastRecord={false}
      />,
    );

    expect((await screen.findByTestId('body-content')).textContent).toContain('second response');
    expect(screen.getByRole('combobox', { name: 'Request details' }).textContent).toContain('Client response');
    expect(bodyEditorMounts).toHaveBeenCalledTimes(1);
  });
});
