import { describe, expect, test } from 'vitest';

import { copilotCaptureQuotaStage } from '../../../../src/pipelines/common/stages/capture-quota.ts';
import { readCopilotUpstreamState } from '../../../../src/state.ts';
import { stubCopilotServices } from '../../../helpers.ts';
import { compose, defineTerminal, err, ok, required, type HttpHeaders, type Result } from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  upstreamSpace,
  type HttpTransportFailure,
  type OutboundHttpFramedResponse,
} from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

const quotaHeaders = (remaining: number): HttpHeaders => [
  ['x-quota-snapshot-premium_interactions', `ent=300&ov=0.0&ovPerm=false&rem=80.0&rst=2026-09-01T00%3A00%3A00Z&totRem=${remaining}`],
];

describe('copilotCaptureQuotaStage', () => {
  test('persists quota snapshots strictly on 2xx ok and 429 error-body and skips 401, 500, body-error, and transport failures', async () => {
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

    const runWithFramed = async (
      framed: Result<OutboundHttpFramedResponse, HttpTransportFailure>,
    ): Promise<number> => {
      const pipeline = compose({
        name: 'test:copilot-capture-quota',
        spaces: [upstreamSpace],
        request: { upstream: required },
        response: { 'outbound.http.framed': required },
        stages: [
          copilotCaptureQuotaStage,
          defineTerminal({
            name: 'test:emit-framed',
            response: { 'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>() },
            execute: async () => ({ 'outbound.http.framed': framed }),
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

    expect(await runWithFramed(err({ kind: 'transport', error: new Error('reset') }))).toBe(0);
    expect(await runWithFramed(ok({ kind: 'ok', head: { status: 200, headers: [] }, body: { kind: 'none' } }))).toBe(0);
    expect(await runWithFramed(ok({
      kind: 'error-body',
      head: { status: 401, headers: quotaHeaders(10) },
      body: { kind: 'none' },
    }))).toBe(0);
    expect(await runWithFramed(ok({
      kind: 'error-body',
      head: { status: 500, headers: quotaHeaders(10) },
      body: { kind: 'none' },
    }))).toBe(0);
    expect(await runWithFramed(ok({
      kind: 'body-error',
      head: { status: 200, headers: quotaHeaders(10) },
      error: { kind: 'transport', error: new Error('stream reset') },
    }))).toBe(0);
    expect(await runWithFramed(ok({
      kind: 'body-error',
      head: { status: 429, headers: quotaHeaders(10) },
      error: { kind: 'transport', error: new Error('stream reset') },
    }))).toBe(0);
    expect(readCopilotUpstreamState(persistedState).quotaSnapshot).toBeNull();

    expect(await runWithFramed(ok({
      kind: 'ok',
      head: { status: 200, headers: quotaHeaders(240) },
      body: { kind: 'none' },
    }))).toBe(1);
    expect(readCopilotUpstreamState(persistedState).quotaSnapshot?.data.quotas.premium_interactions?.quota_remaining).toBe(240);

    expect(await runWithFramed(ok({
      kind: 'error-body',
      head: { status: 429, headers: quotaHeaders(0) },
      body: { kind: 'text', text: 'rate limited' },
    }))).toBe(1);
    expect(readCopilotUpstreamState(persistedState).quotaSnapshot?.data.quotas.premium_interactions?.quota_remaining).toBe(0);
  });
});
