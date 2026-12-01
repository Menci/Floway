import { createGeminiGenerateContentCountTokensEgressPipeline } from './egress.ts';
import { geminiGenerateContentCountTokensSpace } from './lib/facts.ts';
import { buildGeminiGenerateContentCountTokensTargets } from './stages/build-targets.ts';
import { parseGeminiGenerateContentCountTokens } from './stages/parse.ts';
import { createRouteGeminiGenerateContentCountTokensStage } from './stages/route.ts';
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
import { createAnthropicMessagesCountTokensEgressPipeline } from '../anthropic-messages-count-tokens/egress.ts';
import {
  geminiGenerateContentRoutingError,
  normalizeGeminiGenerateContentError,
} from '../gemini-generate-content/lib/errors.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = geminiGenerateContentCountTokensSpace;

export const createGeminiGenerateContentCountTokensHttpPipeline = (
  plugins: readonly UpstreamPlugin[],
): Pipeline<GatewayHttpRequestFacts, HttpResponseExit, GatewayServices> => {
  const geminiTargets = operationTargetsFor(plugins, 'geminiGenerateContentCountTokens');
  const anthropicTargets = operationTargetsFor(plugins, 'anthropicMessagesCountTokens');

  const geminiGenerateContent = createGeminiGenerateContentCountTokensEgressPipeline(plugins);
  const anthropicMessages = createAnthropicMessagesCountTokensEgressPipeline(plugins);

  return compose('geminiGenerateContentCountTokens.http', {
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
      parseGeminiGenerateContentCountTokens,
      createEncodeJsonStage<'geminiGenerateContentCountTokens'>({
        name: 'geminiGenerateContentCountTokens.encode',
        encodeError: (error, http, aborted) => normalizeGeminiGenerateContentError(http, error, aborted),
      }),
      createDiscoverCandidatesStage<'geminiGenerateContentCountTokens'>({
        name: 'geminiGenerateContentCountTokens.discover-candidates',
        kind: 'chat',
        supports: ({ upstream, model }) =>
          (model.endpoints.geminiGenerateContent !== undefined && Object.hasOwn(geminiTargets, upstream.kind))
          || (model.endpoints.anthropicMessages !== undefined && Object.hasOwn(anthropicTargets, upstream.kind)),
        onEmpty: ({ requestedModel, exists }) =>
          geminiGenerateContentRoutingError(
            exists
              ? { kind: 'model-unsupported', model: requestedModel }
              : { kind: 'model-missing', model: requestedModel },
            'countTokens',
          ),
      }),
      buildGeminiGenerateContentCountTokensTargets,
      createTargetFailoverStage<'geminiGenerateContentCountTokens'>({
        name: 'geminiGenerateContentCountTokens.failover',
      }),
    ],
    ending: createRouteGeminiGenerateContentCountTokensStage(geminiTargets),
    targets: {
      geminiGenerateContent,
      anthropicMessages,
    },
  });
};
