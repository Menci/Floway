import { describe, expect, test } from 'vitest';

import { copilotCaptureQuotaStage } from '../../../../src/pipelines/common/stages/capture-quota.ts';
import { readCopilotUpstreamState } from '../../../../src/state.ts';
import { stubCopilotServices } from '../../../helpers.ts';
import { compose, defineTerminal, required, type HttpHeaders } from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  rawError,
  transportError,
  upstreamSpace,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

const quotaHeaders = (remaining: number): HttpHeaders => [
  ['x-quota-snapshot-premium_interactions', `ent=300&ov=0.0&ovPerm=false&rem=80.0&rst=2026-09-01T00%3A00%3A00Z&totRem=${remaining}`],
];

type EmbeddingsOperationResult = ProtocolOperationResult<'openaiEmbeddings'>;
const emptyEmbeddings = { object: 'list' as const, data: [], model: 'text-embedding-3-small', usage: { prompt_tokens: 0, total_tokens: 0 } };

describe('copilotCaptureQuotaStage', () => {
  test('persists quota snapshots strictly on 2xx ok and 429 error responses and skips 401, 500, and transport failures', async () => {
    expect(copilotCaptureQuotaStage.name).toBe('copilot:capture-quota');

    let persistedState: unknown = null;
    const repo = stubUpstreamRuntimeRepo({
      upstreams: {
        getById: async () => null,
        saveState: async (_id, mutate) => {
          persistedState = mutate(persistedState, 1);
        },
      },
    });

    const runWithResponse = async (
      response: EmbeddingsOperationResult,
    ): Promise<number> => {
      const pipeline = compose({
        name: 'test:copilot-capture-quota',
        spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
        request: { upstream: required },
        response: { response: required },
        stages: [
          copilotCaptureQuotaStage,
          defineTerminal({
            name: 'test:emit-response',
            response: { response: required<EmbeddingsOperationResult>() },
            execute: async () => ({ response }),
          }),
        ],
      });
      const result = await runPipeline(
        pipeline,
        { upstream: stubUpstreamSnapshot({ id: 'up_quota', kind: 'copilot' }) },
        stubCopilotServices({ repo }),
      );
      return result.background.length;
    };

    expect(await runWithResponse(transportError(new Error('reset')))).toBe(0);
    expect(await runWithResponse(operationOk({ status: 200, headers: [] }, emptyEmbeddings))).toBe(0);
    expect(await runWithResponse(rawError({ status: 401, headers: quotaHeaders(10) }, { kind: 'none' }))).toBe(0);
    expect(await runWithResponse(rawError({ status: 500, headers: quotaHeaders(10) }, { kind: 'none' }))).toBe(0);
    expect(await runWithResponse(transportError(new Error('stream reset'), { status: 200, headers: quotaHeaders(10) }))).toBe(0);
    expect(await runWithResponse(transportError(new Error('stream reset'), { status: 429, headers: quotaHeaders(10) }))).toBe(0);
    expect(readCopilotUpstreamState(persistedState).quotaSnapshot).toBeNull();

    expect(await runWithResponse(operationOk({ status: 200, headers: quotaHeaders(240) }, emptyEmbeddings))).toBe(1);
    expect(readCopilotUpstreamState(persistedState).quotaSnapshot?.data.quotas.premium_interactions?.quota_remaining).toBe(240);

    expect(await runWithResponse(rawError({ status: 429, headers: quotaHeaders(0) }, { kind: 'text', text: 'rate limited' }))).toBe(1);
    expect(readCopilotUpstreamState(persistedState).quotaSnapshot?.data.quotas.premium_interactions?.quota_remaining).toBe(0);
  });
});
