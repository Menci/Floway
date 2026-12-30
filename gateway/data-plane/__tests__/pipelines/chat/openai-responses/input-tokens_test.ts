import { Hono } from 'hono';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { getCompiledDataPlane, resetCompiledDataPlaneForTesting } from '../../../../src/pipelines/compiled.ts';
import { mountDataPlane } from '../../../../src/routes.ts';
import {
  createTestPipelineEnv,
  makeTestUpstreamRegistration,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import {
  invokeHttpEntry,
  makeSimpleResponseEvents,
  seedUpstreamModel,
  withStubResponses,
} from './fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import type { AuthVars } from '@floway-dev/gateway-runtime';
import { initBackgroundSchedulerResolver, initGatewayRuntimeBindingsResolver } from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import { encodeBase64url, type TextValue } from '@floway-dev/json-shared';
import { compose, defineTerminal, err, ok, required } from '@floway-dev/pipeline';
import { initEnv, initExternalResourceFetcher, initRuntimeKind } from '@floway-dev/platform';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  OPERATION_RESPONSE,
  operationOk,
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_REQUEST,
  upstreamRegistry,
  upstreamSpace,
  type ProtocolOperationResult,
  type UpstreamRegistration,
} from '@floway-dev/upstream';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const dummyAnthropicCountPipeline = compose({
  name: 'test:stub-anthropic-count-tokens',
  spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
  request: UPSTREAM_ANTHROPIC_REQUEST,
  response: OPERATION_RESPONSE,
  stages: [defineTerminal({
    name: 'test:stub-anthropic-count-tokens:terminal',
    response: { response: required<ProtocolOperationResult<'anthropicMessagesCountTokens'>>() },
    execute: async () => ({
      response: operationOk({ status: 200, headers: [] }, { input_tokens: 1 }),
    }),
  })],
});

const dummyResponsesInputTokensPipeline = compose({
  name: 'test:stub-openai-responses-input-tokens',
  spaces: [upstreamSpace, protocolOpSpaces.openaiResponsesInputTokens],
  request: UPSTREAM_REQUEST,
  response: OPERATION_RESPONSE,
  stages: [defineTerminal({
    name: 'test:stub-openai-responses-input-tokens:terminal',
    response: { response: required<ProtocolOperationResult<'openaiResponsesInputTokens'>>() },
    execute: async () => ({
      response: operationOk({ status: 200, headers: [] }, { object: 'response.input_tokens', input_tokens: 1 }),
    }),
  })],
});

const withAsyncUpstreamRegistrations = async <T>(
  registrations: readonly UpstreamRegistration[],
  fn: () => Promise<T>,
): Promise<T> => {
  const previous = upstreamRegistry.list();
  upstreamRegistry.replaceAllForTesting(registrations);
  resetCompiledDataPlaneForTesting();
  try {
    return await fn();
  } finally {
    upstreamRegistry.replaceAllForTesting(previous);
    resetCompiledDataPlaneForTesting();
  }
};

describe('OpenAI Responses /v1/responses/input_tokens', () => {
  it('mounts /v1/responses/input_tokens and /responses/input_tokens, supports omitted/null input, applies non-tier alias rules, and records zero billing rows', async () => {
    const env = createTestPipelineEnv();
    await env.repo.users.save(env.services.auth.user);
    await env.repo.apiKeys.save(env.services.auth.apiKey);
    await seedUpstreamModel(env.repo, {
      model: { id: 'gpt-count-native', endpoints: { openaiResponses: {} } },
    });
    await env.repo.modelAliases.insert({
      id: 'alias_count',
      name: 'count-aliased',
      kind: 'generation',
      selection: 'first-available',
      displayName: null,
      visibleInModelsList: true,
      targets: [{
        target_model_id: 'gpt-count-native',
        rules: {
          reasoning: { effort: 'high' },
          verbosity: 'low',
          serviceTier: 'priority',
        },
      }],
      announcedMetadata: null,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const seenPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const bg: Promise<unknown>[] = [];
    initRuntimeKind('node');
    initEnv(() => undefined);
    initExternalResourceFetcher(env.services.externalResourceFetcher);
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
    initGatewayRuntimeBindingsResolver(() => env.bindings);

    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', env.services.auth.apiKey);
      c.set('user', env.services.auth.user);
      c.set('clientSettings', env.services.auth.clientSettings);
      return await next();
    });
    mountDataPlane(app);

    try {
      await withUpstreamHandlers({
        custom: {
          openaiResponsesInputTokens: async req => {
            seenPayloads.push(req.payload);
            return {
              response: operationOk(
                { status: 200, headers: [['content-type', 'application/json'], ['x-count-src', 'native']] },
                { object: 'response.input_tokens', input_tokens: 34 },
              ),
            };
          },
        },
      }, async () => {
        const res1 = await app.fetch(new Request('https://gateway.test/v1/responses/input_tokens', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${env.services.auth.apiKey.key}`,
          },
          body: JSON.stringify({ model: 'count-aliased', store: true, stream: true }),
        }));
        expect(res1.status).toBe(200);
        expect(res1.headers.get('x-count-src')).toBe('native');
        expect(await res1.json()).toEqual({ object: 'response.input_tokens', input_tokens: 34 });

        const res2 = await app.fetch(new Request('https://gateway.test/responses/input_tokens', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${env.services.auth.apiKey.key}`,
          },
          body: JSON.stringify({ model: 'gpt-count-native', input: null, instructions: 'Count only instructions' }),
        }));
        expect(res2.status).toBe(200);
        expect(await res2.json()).toEqual({ object: 'response.input_tokens', input_tokens: 34 });
      });
      await Promise.all(bg);
    } finally {
      initBackgroundSchedulerResolver(_c => trackBackground);
    }

    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]).toStrictEqual({
      input: [],
      reasoning: { effort: 'high' },
      text: { verbosity: 'low' },
    });
    expect(seenPayloads[1]).toStrictEqual({
      input: [],
      instructions: 'Count only instructions',
    });

    expect(await env.repo.usage.listAll()).toHaveLength(0);
    const perfRows = await env.repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]).toMatchObject({ operation: 'chat', requests: 2 });
  });

  it('hydrates stored previous_response_id and item_reference read-only without mutating stored responses', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1, 12) });
    onTestFinished(() => { vi.useRealTimers(); });

    const env = createTestPipelineEnv({
      auth: { clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 7 * 86400 } }) },
    });
    await env.repo.apiKeys.save(env.services.auth.apiKey);
    await seedUpstreamModel(env.repo, {
      model: { id: 'gpt-session-count', endpoints: { openaiResponses: {} } },
    });

    const seenCountPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    let seedId = '';

    await withStubResponses({
      onGenerate: async () => ({
        response: {
          kind: 'events',
          events: makeSimpleResponseEvents({
            model: 'gpt-session-count',
            text: 'Stored assistant answer',
            responseId: 'resp_up_seed',
            messageId: 'msg_seed_1',
          }).map(e => ok(e)),
        },
      }),
    }, async () => {
      const seedTurn = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: { model: 'gpt-session-count', stream: false, store: true, input: 'Initial question' },
      });
      expect(seedTurn.response.status, seedTurn.bodyText).toBe(200);
      seedId = (JSON.parse(seedTurn.bodyText) as { id: string }).id;
    });

    const refreshItemsSpy = vi.spyOn(env.repo.openaiResponsesItems, 'refreshMany');
    const insertSnapshotSpy = vi.spyOn(env.repo.openaiResponsesSnapshots, 'insert');
    vi.setSystemTime(Date.UTC(2026, 0, 2, 12));

    await withUpstreamHandlers({
      custom: {
        openaiResponsesInputTokens: async req => {
          seenCountPayloads.push(req.payload);
          return {
            response: operationOk({ status: 200, headers: [] }, { object: 'response.input_tokens', input_tokens: 58 }),
          };
        },
      },
    }, async () => {
      const countRes = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesInputTokens, env, {
        path: '/v1/responses/input_tokens',
        body: {
          model: 'gpt-session-count',
          store: true,
          previous_response_id: seedId,
          input: [{ type: 'item_reference', id: 'msg_seed_1' }, { role: 'user', content: 'Follow-up' }],
        },
      });
      expect(countRes.response.status, countRes.bodyText).toBe(200);
      expect(JSON.parse(countRes.bodyText)).toEqual({ object: 'response.input_tokens', input_tokens: 58 });

      const missingPrevRes = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesInputTokens, env, {
        path: '/v1/responses/input_tokens',
        body: { model: 'gpt-session-count', previous_response_id: 'resp_missing_999', input: 'hi' },
      });
      expect(missingPrevRes.response.status).toBe(400);
    });

    expect(seenCountPayloads).toHaveLength(1);
    expect(seenCountPayloads[0]!.previous_response_id).toBeUndefined();
    const serializedInput = JSON.stringify(seenCountPayloads[0]!.input);
    expect(serializedInput).toContain('Initial question');
    expect(serializedInput).toContain('Stored assistant answer');
    expect(serializedInput).toContain('Follow-up');
    expect(seenCountPayloads[0]!.input.some(item => item.type === 'item_reference')).toBe(false);
    expect(refreshItemsSpy).not.toHaveBeenCalled();
    expect(insertSnapshotSpy).not.toHaveBeenCalled();
  });

  it('skips registered upstreams that lack openaiResponsesInputTokens and fails over or translates across protocols', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_azure_no_count',
      kind: 'azure',
      config: { endpoint: 'https://azure.example.test', apiKey: 'az-key' },
      model: { id: 'shared-gpt', endpoints: { openaiResponses: {} } },
    });
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_custom_count',
      kind: 'custom',
      model: { id: 'shared-gpt', endpoints: { openaiResponses: {} } },
    });
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_azure_dual',
      kind: 'azure',
      config: { endpoint: 'https://azure.example.test', apiKey: 'az-key' },
      model: { id: 'dual-model', endpoints: { openaiResponses: {}, anthropicMessages: {} } },
    });

    const dispatchedUpstreams: string[] = [];
    await withAsyncUpstreamRegistrations([
      makeTestUpstreamRegistration('azure', {
        anthropicMessagesCountTokens: dummyAnthropicCountPipeline,
      }),
      makeTestUpstreamRegistration('custom', {
        openaiResponsesInputTokens: dummyResponsesInputTokensPipeline,
      }),
    ], async () => {
      await withUpstreamHandlers({
        custom: {
          openaiResponsesInputTokens: async req => {
            dispatchedUpstreams.push(`custom:${req.upstream.id}`);
            return {
              response: operationOk({ status: 200, headers: [] }, { object: 'response.input_tokens', input_tokens: 19 }),
            };
          },
        },
        azure: {
          anthropicMessagesCountTokens: async req => {
            dispatchedUpstreams.push(`azure-anthropic:${req.upstream.id}`);
            return {
              response: operationOk({ status: 200, headers: [] }, { input_tokens: 23 }),
            };
          },
        },
      }, async () => {
        const failoverRes = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesInputTokens, env, {
          path: '/v1/responses/input_tokens',
          body: { model: 'shared-gpt', input: 'hello' },
        });
        expect(failoverRes.response.status, failoverRes.bodyText).toBe(200);
        expect(JSON.parse(failoverRes.bodyText)).toEqual({ object: 'response.input_tokens', input_tokens: 19 });

        const dualRes = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesInputTokens, env, {
          path: '/v1/responses/input_tokens',
          body: { model: 'dual-model', input: 'hello' },
        });
        expect(dualRes.response.status, dualRes.bodyText).toBe(200);
        expect(JSON.parse(dualRes.bodyText)).toEqual({ object: 'response.input_tokens', input_tokens: 23 });
      });
    });

    expect(dispatchedUpstreams).toEqual([
      'custom:up_custom_count',
      'azure-anthropic:up_azure_dual',
    ]);
  });

  it('translates bidirectionally between Responses input_tokens, Anthropic count_tokens, and Gemini countTokens', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_anth',
      model: {
        id: 'claude-only',
        endpoints: { anthropicMessages: {} },
        options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }),
      },
    });
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_gem',
      model: { id: 'gemini-only', endpoints: { geminiGenerateContent: {} } },
    });
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_resp',
      model: { id: 'responses-only', endpoints: { openaiResponses: {} } },
    });

    let seenAnthropicPayload: AnthropicMessagesPayload<TextValue> | undefined;
    let seenGeminiPayload: GeminiGenerateContentPayload<TextValue> | undefined;
    const seenResponsesPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];

    await withUpstreamHandlers({
      custom: {
        anthropicMessagesCountTokens: async req => {
          seenAnthropicPayload = req.payload;
          return { response: operationOk({ status: 200, headers: [] }, { input_tokens: 41 }) };
        },
        geminiGenerateContentCountTokens: async req => {
          seenGeminiPayload = req.payload;
          return { response: operationOk({ status: 200, headers: [] }, { totalTokens: 67 }) };
        },
        openaiResponsesInputTokens: async req => {
          seenResponsesPayloads.push(req.payload);
          return {
            response: operationOk({ status: 200, headers: [] }, { object: 'response.input_tokens', input_tokens: 92 }),
          };
        },
      },
    }, async () => {
      const respToAnth = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesInputTokens, env, {
        path: '/v1/responses/input_tokens',
        body: {
          model: 'claude-only',
          instructions: 'Be concise.',
          max_output_tokens: 256,
          temperature: 0.5,
          top_p: 0.9,
          service_tier: 'default',
          tools: [{ type: 'web_search' }],
          input: [
            {
              type: 'compaction',
              encrypted_content: encodeBase64url(new TextEncoder().encode(JSON.stringify([{
                type: 'message',
                role: 'user',
                content: [{ type: 'input_text', text: 'Compacted summary handoff' }],
              }]))),
            },
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Count me via Anthropic' }] },
          ],
        },
      });
      expect(respToAnth.response.status, respToAnth.bodyText).toBe(200);
      expect(JSON.parse(respToAnth.bodyText)).toEqual({ object: 'response.input_tokens', input_tokens: 41 });

      const respToGem = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesInputTokens, env, {
        path: '/v1/responses/input_tokens',
        body: {
          model: 'gemini-only',
          instructions: 'Gemini system',
          input: 'Count me via Gemini',
        },
      });
      expect(respToGem.response.status, respToGem.bodyText).toBe(200);
      expect(JSON.parse(respToGem.bodyText)).toEqual({ object: 'response.input_tokens', input_tokens: 67 });

      const anthToResp = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessagesCountTokens, env, {
        path: '/v1/messages/count_tokens',
        body: {
          model: 'responses-only',
          max_tokens: 256,
          system: 'System rules',
          messages: [{ role: 'user', content: 'Count Anthropic via Responses' }],
        },
      });
      expect(anthToResp.response.status, anthToResp.bodyText).toBe(200);
      expect(JSON.parse(anthToResp.bodyText)).toEqual({ input_tokens: 92 });

      const gemToResp = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env, {
        path: '/v1beta/models/responses-only:countTokens',
        body: {
          systemInstruction: { parts: [{ text: 'Gemini sys' }] },
          generationConfig: { maxOutputTokens: 256 },
          contents: [{ role: 'user', parts: [{ text: 'Count Gemini via Responses' }] }],
        },
      });
      expect(gemToResp.response.status, gemToResp.bodyText).toBe(200);
      expect(JSON.parse(gemToResp.bodyText)).toEqual({ totalTokens: 92 });
    });

    expect(seenAnthropicPayload?.tools).toMatchObject([{ name: 'web_search' }]);
    expect(JSON.stringify(seenAnthropicPayload?.messages)).toContain('Compacted summary handoff');
    for (const forbidden of ['max_tokens', 'stream', 'temperature', 'top_p', 'service_tier'] as const) {
      expect(forbidden in (seenAnthropicPayload ?? {})).toBe(false);
    }
    expect(seenGeminiPayload?.systemInstruction).toEqual({ parts: [{ text: 'Gemini system' }] });
    expect(seenResponsesPayloads).toHaveLength(2);
    for (const payload of seenResponsesPayloads) {
      expect('max_output_tokens' in payload).toBe(false);
    }
  });

  it('returns OpenAI error envelopes for invalid payloads, unsupported models, invalid translated counts, and non-JSON upstream errors', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_emb',
      model: { id: 'embed-only', kind: 'embedding', endpoints: { openaiEmbeddings: {} } },
    });
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_err',
      model: { id: 'gpt-err', endpoints: { openaiResponses: {} } },
    });
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_bad_gem',
      model: { id: 'gem-bad', endpoints: { geminiGenerateContent: {} } },
    });

    await withUpstreamHandlers({
      custom: {
        openaiResponsesInputTokens: async () => ({
          response: err({
            kind: 'raw',
            head: { status: 503, headers: [['content-type', 'text/plain']] },
            body: { kind: 'text', text: 'upstream gateway unavailable' },
          }),
        }),
        geminiGenerateContentCountTokens: async () => ({
          response: operationOk({ status: 200, headers: [] }, { totalTokens: 'not-a-number' as unknown as number }),
        }),
      },
    }, async () => {
      const badJson = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesInputTokens, env, {
        path: '/v1/responses/input_tokens',
        body: null,
        rawBody: '{not json',
      });
      expect(badJson.response.status).toBe(400);
      expect(JSON.parse(badJson.bodyText)).toMatchObject({ error: { type: 'invalid_request_error' } });

      const unsupported = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesInputTokens, env, {
        path: '/v1/responses/input_tokens',
        body: { model: 'embed-only', input: 'hello' },
      });
      expect(unsupported.response.status).toBe(400);
      expect(JSON.parse(unsupported.bodyText)).toMatchObject({ error: { type: 'invalid_request_error' } });

      const nonJsonErr = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesInputTokens, env, {
        path: '/v1/responses/input_tokens',
        body: { model: 'gpt-err', input: 'hello' },
      });
      expect(nonJsonErr.response.status).toBe(503);
      expect(JSON.parse(nonJsonErr.bodyText)).toMatchObject({
        error: { message: expect.stringContaining('upstream gateway unavailable') },
      });

      const badTranslated = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesInputTokens, env, {
        path: '/v1/responses/input_tokens',
        body: { model: 'gem-bad', input: 'hello' },
      });
      expect(badTranslated.response.status).toBe(502);
      expect(JSON.parse(badTranslated.bodyText)).toMatchObject({
        error: { type: 'server_error' },
      });
    });
  });
});
