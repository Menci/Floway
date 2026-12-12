import { describe, expect, test } from 'vitest';

import {
  protocolOpSpaces,
  UPSTREAM_REQUEST,
  upstreamSpace,
} from '../../../src/pipeline/space.ts';
import { createBuildHttpRequestStage } from '../../../src/pipeline/stages/build-http-request.ts';
import { createFilterInboundHeadersStage } from '../../../src/pipeline/stages/filter-inbound-headers.ts';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../helpers.ts';
import { compose, defineSpace, defineTerminal, required, setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';

describe('createBuildHttpRequestStage', () => {
  test('composes cleanly with or without preceding outbound.http.headers and projects outbound HTTP fields synchronously', async () => {
    const defaultNamed = createBuildHttpRequestStage('openaiEmbeddings', {
      build: ({ model, payload, headers }) => ({
        url: `https://api.example.test/v1/embeddings/${model.upstreamModelId}`,
        method: 'POST',
        headers: setHeader(headers, 'content-type', 'application/json'),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      }),
    });
    expect(defaultNamed.name).toBe('upstream:openai-embeddings:build-http-request');

    let capturedClosed: {
      url: string;
      method: string;
      headers: HttpHeaders;
      body: HttpRequestBody;
    } | undefined;

    const closedPipeline = compose({
      name: 'test:build-http-closed',
      spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
      request: UPSTREAM_REQUEST,
      response: {},
      stages: [
        defaultNamed,
        defineTerminal({
          name: 'test:capture-closed',
          request: {
            'outbound.http.url': required<string>(),
            'outbound.http.method': required<string>(),
            'outbound.http.headers': required<HttpHeaders>(),
            'outbound.http.body': required<HttpRequestBody>(),
          },
          response: {},
          execute: async req => {
            capturedClosed = {
              url: req['outbound.http.url'],
              method: req['outbound.http.method'],
              headers: req['outbound.http.headers'],
              body: req['outbound.http.body'],
            };
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      closedPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'text-embedding-3-large' }),
        payload: { input: 'hello' },
      },
      stubUpstreamServices(),
    );

    expect(capturedClosed).toEqual({
      url: 'https://api.example.test/v1/embeddings/text-embedding-3-large',
      method: 'POST',
      headers: [['content-type', 'application/json']],
      body: { kind: 'json', value: { input: 'hello', model: 'text-embedding-3-large' } },
    });

    let capturedOpenHeaders: HttpHeaders | undefined;
    const openBuild = createBuildHttpRequestStage('openaiEmbeddings', {
      name: 'custom:openai-embeddings:build-http-request',
      build: ({ model, payload, headers }) => ({
        url: 'https://api.example.test/v1/embeddings',
        method: 'POST',
        headers: setHeader(headers, 'content-type', 'application/json'),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      }),
    });
    expect(openBuild.name).toBe('custom:openai-embeddings:build-http-request');

    const openPipeline = compose({
      name: 'test:build-http-open',
      spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: {},
      stages: [
        createFilterInboundHeadersStage({ allow: ['x-trace-id'] }),
        openBuild,
        defineTerminal({
          name: 'test:capture-open',
          request: {
            'outbound.http.headers': required<HttpHeaders>(),
          },
          response: {},
          execute: async req => {
            capturedOpenHeaders = req['outbound.http.headers'];
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      openPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'text-embedding-3-small' }),
        payload: { input: 'hello' },
        'inbound.http.headers': [
          ['x-trace-id', 'trace-9'],
          ['authorization', 'Bearer dropped'],
        ],
      },
      stubUpstreamServices(),
    );

    expect(capturedOpenHeaders).toEqual([
      ['x-trace-id', 'trace-9'],
      ['content-type', 'application/json'],
    ]);
  });

  test('reads and optionally consumes provider-private Space keys declared via needs and consumes', async () => {
    const privateSpace = defineSpace<{
      'provider.baseUrl': string;
      'provider.accountId': string;
    }>();

    let observedUrl: string | undefined;
    let observedAccountId: string | undefined;
    let observedHasBaseUrl = true;

    const privatePipeline = compose({
      name: 'test:build-http-private',
      spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings, privateSpace],
      request: {
        ...UPSTREAM_REQUEST,
        'provider.baseUrl': required,
        'provider.accountId': required,
      },
      response: {},
      stages: [
        createBuildHttpRequestStage('openaiEmbeddings', {
          name: 'provider:openai-embeddings:build-http-request',
          needs: {
            'provider.baseUrl': required<string>(),
            'provider.accountId': required<string>(),
          },
          consumes: ['provider.baseUrl'],
          build: ({ model, payload, 'provider.baseUrl': baseUrl, 'provider.accountId': accountId }) => ({
            url: `${baseUrl}/v1/embeddings`,
            method: 'POST',
            headers: [['x-account-id', accountId]],
            body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
          }),
        }),
        defineTerminal({
          name: 'test:capture-private',
          request: {
            'outbound.http.url': required<string>(),
            'provider.accountId': required<string>(),
          },
          response: {},
          execute: async req => {
            observedUrl = req['outbound.http.url'];
            observedAccountId = req['provider.accountId'];
            observedHasBaseUrl = 'provider.baseUrl' in req;
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      privatePipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'text-embedding-3-small' }),
        payload: { input: 'hello' },
        'provider.baseUrl': 'https://provider.example.test',
        'provider.accountId': 'acct_42',
      },
      stubUpstreamServices(),
    );

    expect(observedUrl).toBe('https://provider.example.test/v1/embeddings');
    expect(observedAccountId).toBe('acct_42');
    expect(observedHasBaseUrl).toBe(false);
  });
});
