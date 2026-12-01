import { createAnthropicMessagesCountTokensEgressPipeline } from './egress.ts';
import { anthropicMessagesCountTokensSpace } from './lib/facts.ts';
import { buildAnthropicMessagesCountTokensTargets } from './stages/build-targets.ts';
import { parseAnthropicMessagesCountTokens } from './stages/parse.ts';
import { createRouteAnthropicMessagesCountTokensStage } from './stages/route.ts';
import type {
  GatewayHttpRequestFacts,
  HttpResponseExit,
  SelectedCandidate,
  UsageObservation,
} from '../../common/facts.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createEncodeJsonStage } from '../../common/stages/encode-json.ts';
import { createTargetFailoverStage } from '../../common/stages/target-failover.ts';
import { anthropicMessagesRoutingError } from '../anthropic-messages/lib/errors.ts';
import { createGeminiGenerateContentCountTokensEgressPipeline } from '../gemini-generate-content-count-tokens/egress.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = anthropicMessagesCountTokensSpace;

export const createAnthropicMessagesCountTokensHttpPipeline = (
  plugins: readonly UpstreamPlugin[],
): Pipeline<GatewayHttpRequestFacts, HttpResponseExit, GatewayServices> => {
  const anthropicTargets = operationTargetsFor(plugins, 'anthropicMessagesCountTokens');
  const geminiTargets = operationTargetsFor(plugins, 'geminiGenerateContentCountTokens');

  const anthropicMessages = createAnthropicMessagesCountTokensEgressPipeline(plugins);
  const geminiGenerateContent = createGeminiGenerateContentCountTokensEgressPipeline(plugins);

  return compose('anthropicMessagesCountTokens.http', {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      usage: optional<Deferred<UsageObservation>>(),
      candidate: optional<SelectedCandidate>(),
    },
    stages: [
      parseAnthropicMessagesCountTokens,
      createEncodeJsonStage<'anthropicMessagesCountTokens'>({
        name: 'anthropicMessagesCountTokens.encode',
      }),
      createDiscoverCandidatesStage<'anthropicMessagesCountTokens'>({
        name: 'anthropicMessagesCountTokens.discover-candidates',
        kind: 'chat',
        supports: ({ upstream, model }) =>
          (model.endpoints.anthropicMessages !== undefined && Object.hasOwn(anthropicTargets, upstream.kind))
          || (model.endpoints.geminiGenerateContent !== undefined && Object.hasOwn(geminiTargets, upstream.kind)),
        onEmpty: ({ requestedModel, exists }) =>
          anthropicMessagesRoutingError(
            exists
              ? { kind: 'model-unsupported', model: requestedModel }
              : { kind: 'model-missing', model: requestedModel },
            'countTokens',
          ),
      }),
      buildAnthropicMessagesCountTokensTargets,
      createTargetFailoverStage<'anthropicMessagesCountTokens'>({
        name: 'anthropicMessagesCountTokens.failover',
      }),
    ],
    ending: createRouteAnthropicMessagesCountTokensStage(anthropicTargets),
    targets: {
      anthropicMessages,
      geminiGenerateContent,
    },
  });
};
