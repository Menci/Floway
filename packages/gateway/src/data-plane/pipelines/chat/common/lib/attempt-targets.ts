import {
  selectAffinityCandidates,
  type AffinityCandidate,
  type AffinityRequestAnalysis,
  type AffinitySelectionFailure,
} from './affinity/selection.ts';
import type { CandidateEntry } from '../../../common/facts.ts';
import { pluginsByKind } from '../../../common/lib/plugins.ts';
import type { ChatAttemptTarget } from '../facts.ts';
import type { ChatTargetApi, UpstreamKind, UpstreamPayload, UpstreamPlugin } from '@floway-dev/upstream';

export const CHAT_TARGET_PREFERENCES = {
  anthropicMessages: ['anthropicMessages', 'openaiResponses', 'openaiChatCompletions', 'geminiGenerateContent'],
  geminiGenerateContent: ['geminiGenerateContent', 'openaiChatCompletions', 'anthropicMessages', 'openaiResponses'],
  openaiChatCompletions: ['openaiChatCompletions', 'anthropicMessages', 'openaiResponses', 'geminiGenerateContent'],
  openaiResponses: ['openaiResponses', 'anthropicMessages', 'openaiChatCompletions', 'geminiGenerateContent'],
} as const satisfies Record<ChatTargetApi, readonly ChatTargetApi[]>;

const hasProviderTarget = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
  operation: ChatTargetApi,
  kind: UpstreamKind,
): boolean => plugins.get(kind)?.pipelines[operation] !== undefined;

export const pickChatTarget = (
  source: ChatTargetApi,
  candidate: Pick<CandidateEntry, 'upstream' | 'model'>,
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): ChatTargetApi | undefined =>
  CHAT_TARGET_PREFERENCES[source].find(
    target => Boolean(candidate.model.endpoints[target]) && hasProviderTarget(plugins, target, candidate.upstream.kind),
  );

const isPluginList = (
  value: readonly UpstreamPlugin[] | ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): value is readonly UpstreamPlugin[] => Array.isArray(value);

export const buildChatAttemptTargets = <Op extends ChatTargetApi>(
  source: Op,
  candidates: readonly CandidateEntry[],
  affinity: AffinityRequestAnalysis<UpstreamPayload<Op>, AffinityCandidate>,
  plugins: readonly UpstreamPlugin[] | ReadonlyMap<UpstreamKind, UpstreamPlugin>,
  preparePayload?: (payload: UpstreamPayload<Op>, candidate: CandidateEntry) => UpstreamPayload<Op>,
): readonly ChatAttemptTarget<Op>[] | AffinitySelectionFailure => {
  const byKind = isPluginList(plugins) ? pluginsByKind(plugins) : plugins;
  const available = candidates.flatMap(candidate => {
    const operation = pickChatTarget(source, candidate, byKind);
    return operation === undefined
      ? []
      : [{
        candidate,
        operation,
        upstream: candidate.upstream,
        model: candidate.model,
        ...(candidate.rules === undefined ? {} : { rules: candidate.rules }),
      } satisfies AffinityCandidate & { candidate: CandidateEntry; operation: ChatTargetApi }];
  });
  const selected = selectAffinityCandidates(available, affinity);
  if ('kind' in selected) return selected;
  return selected.candidates.map(item => {
    const materialized = selected.payloadFor(item);
    return {
      ...item.candidate,
      operation: item.operation,
      payload: preparePayload === undefined ? materialized : preparePayload(materialized, item.candidate),
    };
  });
};
