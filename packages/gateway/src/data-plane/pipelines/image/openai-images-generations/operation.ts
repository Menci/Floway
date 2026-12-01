import { createOpenAIImagesGenerationsCore } from './lib/core.ts';
import {
  gatewayFactsFor,
  type SelectedCandidate,
  type UsageObservation,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred, type Entry } from '@floway-dev/pipeline';
import type { OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';
import type { UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = gatewayFactsFor<'openaiImagesGenerations'>();

export interface OpenAIImagesGenerationsOperationEntry {
  readonly 'http.headers': HttpHeaders;
  readonly 'serve.startedAt': number;
  readonly payload: OpenAIImagesGenerationsPayload;
}

export interface OpenAIImagesGenerationsOperationExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiImagesGenerations'>;
  readonly candidate?: SelectedCandidate;
  readonly usage?: Deferred<UsageObservation>;
}

export const createOpenAIImagesGenerationsOperation = (
  plugins: readonly UpstreamPlugin[],
): Entry<OpenAIImagesGenerationsOperationEntry, OpenAIImagesGenerationsOperationExit, GatewayServices> => {
  const { stages, ending, targets } = createOpenAIImagesGenerationsCore(plugins);
  const entry = {
    'http.headers': required<HttpHeaders>(),
    'serve.startedAt': required<number>(),
    payload: required<OpenAIImagesGenerationsPayload>(),
  };
  const exit = {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
    candidate: optional<SelectedCandidate>(),
    usage: optional<Deferred<UsageObservation>>(),
  };
  return asEntry(
    Object.keys(targets).length > 0
      ? compose('openaiImagesGenerations.operation', {
          entry,
          exit,
          stages: [...stages],
          ending,
          targets,
        })
      : compose('openaiImagesGenerations.operation', {
          entry,
          exit,
          stages: [...stages],
          ending: createUnsupportedProviderStage('openaiImagesGenerations'),
        }),
  );
};
