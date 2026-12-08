import { gatewayCoreSpaces } from '../../../common/space.ts';
import { applyNullUnresolvedFunctionCallNamespace } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';

export const nullUnresolvedFunctionCallNamespaceStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:null-unresolved-function-call-namespace',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const payload = applyNullUnresolvedFunctionCallNamespace(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
