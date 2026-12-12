import { describe, expect, test } from 'vitest';

import { vertexPipelines } from '../../src/pipelines/index.ts';
import { recordingFetcher, userCredentials, vertexRecord, vertexRuntimeRepo } from '../fixtures.ts';
import { jsonResponse, runPipeline } from '@floway-dev/test-utils';
import { toUpstreamSnapshot } from '@floway-dev/upstream';
import {
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/upstream/testing';

const setupVertex = () => {
  const record = vertexRecord({
    projectId: 'demo-proj',
    location: 'global',
    credentials: userCredentials(),
  });
  const runtimeRepo = vertexRuntimeRepo(record);
  return {
    snapshot: toUpstreamSnapshot(record),
    repo: runtimeRepo.repo,
  };
};

describe('vertexPipelines', () => {
  test('attaches anthropic-beta when non-empty and omits it when empty on Anthropic ops', async () => {
    expect(vertexPipelines.anthropicMessagesCountTokens.name).toBe('vertex:anthropic-messages-count-tokens');
    const { snapshot, repo } = setupVertex();
    const { fetcher, api } = recordingFetcher(() => jsonResponse({ input_tokens: 4 }));
    const services = stubUpstreamServices({
      http: { fetcher: () => fetcher },
      repo,
    });

    await runPipeline(
      vertexPipelines.anthropicMessagesCountTokens,
      {
        upstream: snapshot,
        model: stubUpstreamModel({ upstreamModelId: 'claude-sonnet-4-5@20250929' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m-2025-08-07'],
      },
      services,
    );

    await runPipeline(
      vertexPipelines.anthropicMessagesCountTokens,
      {
        upstream: snapshot,
        model: stubUpstreamModel({ upstreamModelId: 'claude-sonnet-4-5@20250929' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      services,
    );

    expect(api).toHaveLength(2);
    expect(api[0]!.headers.get('anthropic-beta')).toBe('context-1m-2025-08-07');
    expect(api[0]!.headers.get('content-type')).toBe('application/json');
    expect(api[1]!.headers.get('anthropic-beta')).toBeNull();
  });

  test('rejects non-vertex snapshots pre-network with zero OAuth or API requests', async () => {
    const { repo } = setupVertex();
    const { fetcher, api, token } = recordingFetcher(() => jsonResponse({}));

    await expect(runPipeline(
      vertexPipelines.anthropicMessages,
      {
        upstream: stubUpstreamSnapshot({ kind: 'custom', config: {} }),
        model: stubUpstreamModel({ upstreamModelId: 'claude-sonnet-4-5@20250929' }),
        payload: { max_tokens: 16, messages: [] },
        anthropicBeta: [],
      },
      stubUpstreamServices({
        http: { fetcher: () => fetcher },
        repo,
      }),
    )).rejects.toThrow('Expected vertex upstream record, got custom');

    expect(token).toHaveLength(0);
    expect(api).toHaveLength(0);
  });

  test('preserves wire HTTP 401 on Gemini gRPC code 16 UNAUTHENTICATED and triggers token invalidation and retry', async () => {
    const staleToken = 'ya29.stale-cached-token';
    const record = vertexRecord(
      {
        projectId: 'demo-proj',
        location: 'global',
        credentials: userCredentials(),
      },
      undefined,
      {
        accessToken: {
          token: staleToken,
          expiresAt: Date.now() + 30 * 60 * 1000,
        },
      },
    );
    const runtimeRepo = vertexRuntimeRepo(record);
    const gemini401Body = [{
      error: {
        code: 16,
        status: 'UNAUTHENTICATED',
        message: 'Request had invalid authentication credentials.',
      },
    }];

    let apiAttempt = 0;
    const { fetcher, api, token } = recordingFetcher(() => {
      apiAttempt += 1;
      if (apiAttempt === 1) {
        return jsonResponse(gemini401Body, 401);
      }
      return jsonResponse({ totalTokens: 42 });
    });

    const services = stubUpstreamServices({
      http: { fetcher: () => fetcher },
      repo: runtimeRepo.repo,
    });

    const recovered = await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      {
        upstream: toUpstreamSnapshot(record),
        model: stubUpstreamModel({ upstreamModelId: 'gemini-2.5-pro' }),
        payload: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
      },
      services,
    );

    expect(recovered.response.response.ok).toBe(true);
    if (recovered.response.response.ok) {
      expect(recovered.response.response.value.head.status).toBe(200);
      expect(recovered.response.response.value.body).toEqual({ totalTokens: 42 });
    }
    expect(token).toHaveLength(1);
    expect(api).toHaveLength(2);
    expect(api[0]!.headers.get('authorization')).toBe(`Bearer ${staleToken}`);
    expect(api[1]!.headers.get('authorization')).toBe('Bearer ya29.token-1');

    // When a freshly minted token also receives HTTP 401 with gRPC code 16, wire status 401 is preserved.
    const persistent401Record = vertexRecord({
      projectId: 'demo-proj',
      location: 'global',
      credentials: userCredentials(),
    });
    const persistentRepo = vertexRuntimeRepo(persistent401Record);
    const persistent = recordingFetcher(() => jsonResponse(gemini401Body, 401));
    const persistentRun = await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      {
        upstream: toUpstreamSnapshot(persistent401Record),
        model: stubUpstreamModel({ upstreamModelId: 'gemini-2.5-pro' }),
        payload: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
      },
      stubUpstreamServices({
        http: { fetcher: () => persistent.fetcher },
        repo: persistentRepo.repo,
      }),
    );

    expect(persistentRun.response.response.ok).toBe(false);
    if (!persistentRun.response.response.ok) {
      expect(persistentRun.response.response.error.kind).toBe('protocol');
      if (persistentRun.response.response.error.kind === 'protocol') {
        expect(persistentRun.response.response.error.head.status).toBe(401);
        expect(persistentRun.response.response.error.error).toEqual(gemini401Body[0]);
      }
    }
  });
});
