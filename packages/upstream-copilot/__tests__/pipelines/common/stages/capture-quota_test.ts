import { describe, expect, test } from 'vitest';

import { copilotCaptureQuotaStage } from '../../../../src/pipelines/common/stages/capture-quota.ts';
import { readCopilotUpstreamState } from '../../../../src/state.ts';
import { compose, defineTerminal, err, ok, required, type Result } from '@floway-dev/pipeline';
import {
  runPipeline,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  upstreamBaseSpace,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '@floway-dev/upstream';

describe('copilotCaptureQuotaStage', () => {
  test('persists valid quota snapshot via scope.detach and leaves state untouched on missing headers or transport error', async () => {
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

    const runWithHead = async (
      head: ReturnType<typeof ok<{ status: number; headers: readonly [string, string][] }>> | ReturnType<typeof err<{ kind: 'transport'; error: Error }>>,
    ): Promise<number> => {
      const pipeline = compose({
        name: 'test:copilot-capture-quota',
        spaces: [upstreamBaseSpace],
        request: { upstream: required },
        response: { 'outbound.http.head': required },
        stages: [
          copilotCaptureQuotaStage,
          defineTerminal({
            name: 'test:emit-head',
            response: { 'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>() },
            execute: async () => ({ 'outbound.http.head': head }),
          }),
        ],
      });
      const result = await runPipeline(
        pipeline,
        { upstream: stubUpstreamSnapshot({ id: 'up_quota', kind: 'copilot' }) },
        stubUpstreamServices({ repo }),
      );
      return result.background.length;
    };

    expect(await runWithHead(err({ kind: 'transport', error: new Error('reset') }))).toBe(0);
    expect(await runWithHead(ok({ status: 200, headers: [] }))).toBe(0);
    expect(readCopilotUpstreamState(persistedState).quotaSnapshot).toBeNull();

    expect(await runWithHead(ok({
      status: 200,
      headers: [
        ['x-quota-snapshot-premium_interactions', 'ent=300&ov=0.0&ovPerm=false&rem=80.0&rst=2026-09-01T00%3A00%3A00Z&totRem=240'],
      ],
    }))).toBe(1);
    expect(readCopilotUpstreamState(persistedState).quotaSnapshot?.data.quotas.premium_interactions?.quota_remaining).toBe(240);
  });
});
