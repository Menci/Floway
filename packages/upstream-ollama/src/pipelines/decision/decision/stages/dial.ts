import { ollamaDialRequestProvides, ollamaDialResponseNeeds, ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../../common/facts.ts';
import { buildOllamaJsonRequest } from '../../../common/lib/request.ts';
import { decodeResult, formatOpenAIError } from '../../../common/lib/response.ts';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';

const { defineStage } = ollamaFactsFor<'decision'>();

export const dialDecision = defineStage({
  name: 'ollama.decision.dial',
  through: {
    request: {
      needs: ollamaEntryFor<'decision'>(),
      provides: ollamaDialRequestProvides,
      consumes: ['payload'],
    },
    response: {
      needs: ollamaDialResponseNeeds,
      provides: ollamaExitFor<'decision'>(),
      consumes: ['http.error'],
    },
  },
  async execute(facts, scope) {
    const { payload, ...rest } = facts;
    const target = rest.model.decisionTarget;
    // https://docs.ollama.com/capabilities/decision
    if (target?.protocol !== 'typesafe-systemone') {
      throw new Error(`Ollama decision model ${rest.model.id} must use a System One target`);
    }
    const body = serializeDecisionRequest(target.protocol, rest.model.upstreamModelId, payload);
    const request = buildOllamaJsonRequest(
      rest['http.headers'],
      rest.upstream,
      target.path ?? DEFAULT_DECISION_PATHS[target.protocol],
      body,
    );
    const { 'http.error': failure, ...answer } = await scope.next({ ...rest, ...request });
    const parsed = await decodeResult(answer.http, failure, scope, formatOpenAIError, bytes => ({ ok: true, value: bytes }));
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});
