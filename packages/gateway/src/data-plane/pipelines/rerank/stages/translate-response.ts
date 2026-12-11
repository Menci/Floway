import {
  defineBranch,
  getHeader,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import {
  renderRerankResponse,
  type CanonicalRerankRequest,
} from '@floway-dev/protocols/rerank';
import {
  operationOk,
  requireRerankTarget,
  UpstreamContractError,
  type OperationOk,
  type ProtocolOperationError,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Cross-dialect rerank response translation sitting above target metering and
// below `run-failover` (isomorphic to Chat `route-target`). Translates
// canonical 2xx responses into the caller's source dialect (`canonical.raw` on
// same-dialect passthrough, `renderRerankResponse` across dialects). A render
// failure occurs after the valid 2xx response has already been billed, so it
// throws `UpstreamContractError` to halt failover and preserve upstream headers
// on the protocol-native 502 response.
export const createTranslateRerankStage = (sourceProtocol: RerankSourceProtocol) =>
  defineBranch({
    name: `gateway:rerank:${sourceProtocol}:translate-response`,
    request: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalRerankRequest>(),
    },
    to: {
      target: {
        response: {
          needs: {
            response: required<ProtocolOperationResult<'rerank'>>(),
          },
          provides: {
            response: required<Result<OperationOk<Record<string, unknown>>, ProtocolOperationError<'rerank'>>>(),
          },
        },
      },
    },
    execute: async (req, scope) => {
      const rerankTarget = requireRerankTarget(req.model);

      const res = await scope.to.target(req);
      if (!res.response.ok) {
        return { ...res, response: res.response };
      }

      const { head, body: canonical } = res.response.value;
      if (sourceProtocol === rerankTarget.protocol) {
        return { ...res, response: operationOk(head, canonical.raw) };
      }

      try {
        const rendered = renderRerankResponse(sourceProtocol, rerankTarget.protocol, canonical, req.payload);
        return { ...res, response: operationOk(head, rendered) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new UpstreamContractError(message, {
          status: head.status,
          contentType: getHeader(head.headers, 'content-type') ?? null,
          bodySnippet: '',
          headers: head.headers,
          cause: error,
        });
      }
    },
  });
