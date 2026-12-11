import { gatewayCoreResponseSlots } from '../../common/index.ts';
import { rerankBadGatewayError } from '../lib/errors.ts';
import {
  defineBranch,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { RerankSourceProtocol, RerankTarget } from '@floway-dev/protocols/common';
import {
  renderRerankResponse,
  type CanonicalRerankRequest,
} from '@floway-dev/protocols/rerank';
import {
  operationOk,
  type OperationOk,
  type ProtocolOperationError,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Cross-dialect rerank response translation sitting above target metering and
// below `run-failover` (isomorphic to Chat `route-target`). Extracts the
// model's required `rerankTarget` once into the target pipeline and translates
// canonical 2xx responses into the caller's source dialect (`canonical.raw` on
// same-dialect passthrough, `renderRerankResponse` across dialects).
export const createTranslateRerankStage = (sourceProtocol: RerankSourceProtocol) =>
  defineBranch({
    name: `gateway:rerank:${sourceProtocol}:translate-response`,
    request: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalRerankRequest>(),
    },
    to: {
      target: {
        request: {
          provides: {
            rerankTarget: required<RerankTarget>(),
          },
        },
        response: {
          needs: gatewayCoreResponseSlots<'rerank'>(),
          provides: {
            response: required<Result<OperationOk<Record<string, unknown>>, ProtocolOperationError<'rerank'>>>(),
          },
        },
      },
    },
    execute: async (req, scope) => {
      const rerankTarget = req.model.rerankTarget;
      if (rerankTarget === undefined) {
        throw new Error(`Rerank model ${req.model.id} has no outbound target`);
      }

      const res = await scope.to.target({
        ...req,
        rerankTarget,
      });
      if (!res.response.ok) {
        return {
          ...res,
          response: res.response,
        };
      }

      const { head, value: canonical } = res.response.value;
      if (sourceProtocol === rerankTarget.protocol) {
        return {
          ...res,
          response: operationOk(head, canonical.raw),
        };
      }

      try {
        const rendered = renderRerankResponse(sourceProtocol, rerankTarget.protocol, canonical, req.payload);
        return {
          ...res,
          response: operationOk(head, rendered),
        };
      } catch (error) {
        return {
          ...res,
          ...rerankBadGatewayError(sourceProtocol, head, error),
        };
      }
    },
  });
