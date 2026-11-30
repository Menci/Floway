import { azureDecisionUrl } from '../../../../endpoint.ts';
import { parseAzureResult, serializeJsonBody } from '../../../common/lib/http.ts';
import { createAzureDialStage } from '../../../common/stages/dial.ts';
import { serializeDecisionRequest } from '@floway-dev/protocols/decision';

// https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision
const AZURE_DECISION_PROTOCOL = 'typesafe-systemone';

export const dialAzureDecision = createAzureDialStage<'decision'>({
  name: 'azure.decision.dial',
  prepare: ({ endpoint, model, payload }) => {
    const target = model.decisionTarget;
    if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
    if (target.protocol !== AZURE_DECISION_PROTOCOL) {
      throw new Error(`Azure decision model ${model.id} requires ${AZURE_DECISION_PROTOCOL} target, got ${target.protocol}`);
    }
    return {
      url: azureDecisionUrl(endpoint, target.path),
      ...serializeJsonBody(serializeDecisionRequest(target.protocol, model.upstreamModelId, payload)),
      state: undefined,
    };
  },
  parse: ({ http, failure, scope }) =>
    parseAzureResult(http, failure, scope, bytes => ({ ok: true, value: bytes })),
});
