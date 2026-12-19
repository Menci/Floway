import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { copilotWebRegistration } from '../src';
import { copilotWebEn } from '../src/locales/en';
import type { CopilotRecord } from '../src/quota';
import { createUpstreamWebTestRecord, UpstreamConfigSectionHarness } from '@floway-dev/upstream-web/testing';
import { advance } from '@floway-dev/web-lib/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

const DEVICE_LOGIN_START = '/api/upstreams/copilot/oauth/device-login/start';
const DEVICE_LOGIN_POLL = '/api/upstreams/copilot/oauth/device-login/poll';

const INTERVAL_SECONDS = 5;

const flow = {
  device_code: 'device-code',
  user_code: 'ABCD-1234',
  verification_uri: 'https://github.com/login/device',
  expires_in: 900,
  interval: INTERVAL_SECONDS,
};

const record = createUpstreamWebTestRecord<CopilotRecord>('up_copilot', {
  name: 'Copilot',
  kind: 'copilot',
  config: { githubHost: 'github.com', user: { login: '', avatar_url: '', name: null, id: 0 } },
  state: null,
});

let pollResponse: () => Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn>;
let startRecord: { config: { githubHost: string } } | null;

const pollCount = () =>
  fetchMock.mock.calls.filter(([input]) => String(input).includes(DEVICE_LOGIN_POLL)).length;

const startFlow = async () => {
  renderInApp(<UpstreamConfigSectionHarness record={record} registration={copilotWebRegistration} />);
  fireEvent.click(screen.getByRole('button', { name: copilotWebEn.editor.connect }));
  await advance(0);
  expect(screen.getByText(flow.user_code)).toBeTruthy();
};

beforeEach(() => {
  vi.useFakeTimers();
  startRecord = null;
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const { pathname } = new URL(request.url, 'http://localhost');
    if (pathname === DEVICE_LOGIN_START) {
      const body = (await request.clone().json()) as { record: { config: { githubHost: string } } };
      startRecord = body.record;
      return Response.json({ ...flow, verification_uri: `https://${body.record.config.githubHost}/login/device` });
    }
    if (pathname === DEVICE_LOGIN_POLL) return await pollResponse();
    throw new Error(`Unexpected request to ${pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Copilot device-flow polling', () => {
  it('sends a required GHE host and locks it for the active device flow', async () => {
    pollResponse = async () => Response.json({ status: 'pending' });
    renderInApp(<UpstreamConfigSectionHarness record={record} registration={copilotWebRegistration} />);
    const host = screen.getByRole('textbox', { name: copilotWebEn.editor.githubHost }) as HTMLInputElement;
    const connect = screen.getByRole('button', { name: copilotWebEn.editor.connect }) as HTMLButtonElement;

    expect(host.value).toBe('github.com');
    expect(host.required).toBe(true);
    fireEvent.change(host, { target: { value: '   ' } });
    expect(connect.disabled).toBe(true);
    fireEvent.click(connect);
    await advance(0);
    expect(startRecord).toBeNull();

    fireEvent.change(host, { target: { value: 'octocorp.ghe.com' } });
    expect(connect.disabled).toBe(false);
    fireEvent.click(connect);
    await advance(0);

    expect(startRecord?.config.githubHost).toBe('octocorp.ghe.com');
    expect(host.readOnly).toBe(true);
    expect(screen.getByRole('link').getAttribute('href')).toBe('https://octocorp.ghe.com/login/device');
  });

  it('ends the flow and surfaces the message when GitHub rejects the device code', async () => {
    pollResponse = async () => Response.json({ error: { message: 'expired_token' } }, { status: 400 });
    await startFlow();

    await advance(INTERVAL_SECONDS * 1000);
    expect(pollCount()).toBe(1);
    expect(screen.getByText('expired_token')).toBeTruthy();
    expect(screen.queryByText(flow.user_code)).toBeNull();

    await advance(INTERVAL_SECONDS * 1000 * 4);
    expect(pollCount()).toBe(1);
  });

  it('keeps polling when the reply says nothing about the device code', async () => {
    pollResponse = async () => Response.json({ error: { message: 'Bad Gateway' } }, { status: 502 });
    await startFlow();

    await advance(INTERVAL_SECONDS * 1000);
    expect(pollCount()).toBe(1);
    await advance(INTERVAL_SECONDS * 1000);
    expect(pollCount()).toBe(2);
    expect(screen.getByText(flow.user_code)).toBeTruthy();
    expect(screen.queryByText('Bad Gateway')).toBeNull();
  });
});
