import { describe, expect, test } from 'vitest';

import { vertexPipelines } from '../../src/pipelines/index.ts';
import { recordingFetcher, userCredentials, vertexRecord, vertexRuntimeRepo } from '../fixtures.ts';
import {
  jsonResponse,
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import { toUpstreamSnapshot } from '@floway-dev/upstream';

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
});
