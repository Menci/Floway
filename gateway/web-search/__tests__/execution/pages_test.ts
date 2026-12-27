import { expect, test } from 'vitest';

import { matchPages } from '../../src/execution/pages.ts';

const page = (url: string, content = 'body') => ({
  url, title: 'title', content, truncated: false, fullContentBytes: content.length,
});

test('pairs a unique remaining redirect only for one-to-one batches', () => {
  const exact = 'https://example.com/doc';
  const redirected = 'https://www.example.com';
  const target = 'https://example.com/';
  const batch = { type: 'ok' as const, pages: [page(exact, 'exact'), page(target, 'redirected')], failures: [] };
  const urls = [exact, redirected];
  const claimed = matchPages(urls, batch, 'one-to-one');
  expect(claimed.get(exact)).toMatchObject({ page: { requestedUrl: exact, content: 'exact' } });
  expect(claimed.get(redirected)).toMatchObject({ page: { requestedUrl: redirected, returnedUrl: target, content: 'redirected' } });
  expect(matchPages(urls, batch, 'by-url').get(redirected)).toMatchObject({ status: 'failed', error: { code: 'missing-page' } });
});

test('does not guess when two redirect destinations are ambiguous', () => {
  const urls = ['https://www.one.test', 'https://www.two.test'];
  const pages = matchPages(urls, {
    type: 'ok', pages: [page('https://one.test/'), page('https://two.test/')], failures: [],
  }, 'one-to-one');
  for (const url of urls) expect(pages.get(url)).toMatchObject({ status: 'failed', error: { code: 'missing-page' } });
});

test('matches exact and fragment variants without losing per-page failures', () => {
  const urls = ['https://site.test/#a', 'https://site.test/', 'https://bad.test/'];
  const batch = {
    type: 'ok' as const,
    pages: [page('https://site.test/', 'base'), page('https://site.test/#b', 'other')],
    failures: [{ url: urls[2]!, errorCode: 'too_many_requests' as const, upstreamStatus: 429, message: 'rate limited' }],
  };
  const pages = matchPages(urls, batch, 'one-to-one');
  expect(pages.get(urls[0]!)).toMatchObject({ page: { content: 'other' } });
  expect(pages.get(urls[1]!)).toMatchObject({ page: { content: 'base' } });
  expect(pages.get(urls[2]!)).toMatchObject({ status: 'failed', scope: 'operation', error: { code: 'too_many_requests', upstreamStatus: 429, message: 'rate limited' } });
  const shared = matchPages(urls, { ...batch, pages: batch.pages.slice(0, 1) }, 'by-url');
  for (const url of urls.slice(0, 2)) expect(shared.get(url)).toMatchObject({ page: { content: 'base', requestedUrl: url } });
});

test('preserves known request identity even when redirects exchange destinations', () => {
  const urls = ['https://a.test/', 'https://b.test/'];
  const pages = matchPages(urls, {
    type: 'ok',
    pages: [
      { ...page(urls[1]!, 'first'), requestedUrl: urls[0]! },
      { ...page(urls[0]!, 'second'), requestedUrl: urls[1]! },
    ],
    failures: [],
  }, 'one-to-one');
  expect(pages.get(urls[0]!)).toMatchObject({ page: { content: 'first', returnedUrl: urls[1] } });
  expect(pages.get(urls[1]!)).toMatchObject({ page: { content: 'second', returnedUrl: urls[0] } });
});
