import { createOpenAIImagesEditsCore } from './lib/core.ts';
import {
  gatewayFactsFor,
  type SelectedCandidate,
  type UsageObservation,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred, type Entry } from '@floway-dev/pipeline';
import type { OpenAIImagesEditsPayload } from '@floway-dev/protocols/openai-images';
import type { UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = gatewayFactsFor<'openaiImagesEdits'>();

export interface OpenAIImagesEditsOperationEntry {
  readonly 'http.headers': HttpHeaders;
  readonly 'serve.startedAt': number;
  readonly requestedModel: string;
  readonly payload: OpenAIImagesEditsPayload;
}

export interface OpenAIImagesEditsOperationExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiImagesEdits'>;
  readonly candidate?: SelectedCandidate;
  readonly usage?: Deferred<UsageObservation>;
}

export const createOpenAIImagesEditsOperation = (
  plugins: readonly UpstreamPlugin[],
): Entry<OpenAIImagesEditsOperationEntry, OpenAIImagesEditsOperationExit, GatewayServices> => {
  const { stages, ending, targets } = createOpenAIImagesEditsCore(plugins);
  const entry = {
    'http.headers': required<HttpHeaders>(),
    'serve.startedAt': required<number>(),
    requestedModel: required<string>(),
    payload: required<OpenAIImagesEditsPayload>(),
  };
  const exit = {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
    candidate: optional<SelectedCandidate>(),
    usage: optional<Deferred<UsageObservation>>(),
  };
  return asEntry(
    Object.keys(targets).length > 0
      ? compose('openaiImagesEdits.operation', {
          entry,
          exit,
          stages: [...stages],
          ending,
          targets,
        })
      : compose('openaiImagesEdits.operation', {
          entry,
          exit,
          stages: [...stages],
          ending: createUnsupportedProviderStage('openaiImagesEdits'),
        }),
  );
};
