import { expect, test } from 'vitest';

import { runUpstreamTransport } from '../src/transport-error.ts';
import { HttpBodySourceError, HttpTransportError, isFailoverTransportError } from '@floway-dev/http';
import { ProxyDialError } from '@floway-dev/proxy';

test('network failures are wrapped in HttpTransportError preserving cause while successful responses keep identity', async () => {
  const cause = new TypeError('connection reset');
  await expect(runUpstreamTransport(async () => { throw cause; })).rejects.toMatchObject({
    name: HttpTransportError.name,
    cause,
  });
  const response = new Response('ok');
  expect(await runUpstreamTransport(async () => response)).toBe(response);
});

test('transport classification excludes caller cancellations, configuration errors and mixed internal failures', async () => {
  const abort = new DOMException('cancelled', 'AbortError');
  const aborted = new AbortController();
  aborted.abort(abort);
  const active = new AbortController();
  const dial = new ProxyDialError('refused', 'tcp-connect');
  const configDial = new ProxyDialError('invalid proxy', 'config');
  const existingTransport = new HttpTransportError(new Error('already wrapped'));

  await expect(runUpstreamTransport(async () => { throw abort; }, aborted.signal)).rejects.toBe(abort);
  await expect(runUpstreamTransport(async () => { throw abort; }, active.signal)).rejects.toMatchObject({
    name: HttpTransportError.name,
    cause: abort,
  });
  await expect(runUpstreamTransport(async () => { throw abort; })).rejects.toMatchObject({
    name: HttpTransportError.name,
    cause: abort,
  });
  await expect(runUpstreamTransport(async () => { throw dial; })).rejects.toBe(dial);
  await expect(runUpstreamTransport(async () => { throw configDial; })).rejects.toBe(configDial);
  await expect(runUpstreamTransport(async () => { throw existingTransport; })).rejects.toBe(existingTransport);

  expect(isFailoverTransportError(new AggregateError([dial, new HttpTransportError(new Error('fetch failed'))]))).toBe(true);
  for (const error of [abort, configDial, new AggregateError([]), new AggregateError([dial, new Error('repo failed')])]) {
    expect(isFailoverTransportError(error)).toBe(false);
  }
});

test('a response body failure stays outside the pre-response transport boundary', async () => {
  const cause = new Error('stream disconnected');
  const response = await runUpstreamTransport(async () => new Response(new ReadableStream({
    start(controller) { controller.error(cause); },
  })));
  await expect(response.text()).rejects.toBe(cause);
});

test('HttpBodySourceError and Undici-wrapped body-source failures unwrap directly without HttpTransportError wrapping', async () => {
  const directBodyErr = new HttpBodySourceError('blob missing');
  const undiciWrapped = new TypeError('fetch failed', { cause: directBodyErr });

  const thrownDirect = await runUpstreamTransport(async () => { throw directBodyErr; }).catch((e: unknown) => e);
  expect(thrownDirect).toBe(directBodyErr);

  const thrownWrapped = await runUpstreamTransport(async () => { throw undiciWrapped; }).catch((e: unknown) => e);
  expect(thrownWrapped).toBe(directBodyErr);
});
