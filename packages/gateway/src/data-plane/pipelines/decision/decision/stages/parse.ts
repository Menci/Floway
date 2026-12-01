import { gatewayFactsFor } from '../../../common/facts.ts';
import { jsonHttpResponse, localHttpHead, openaiErrorPayload } from '../../../common/lib/errors.ts';
import { parseJsonRequestBody } from '../../../common/lib/parse-body.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import { parseDecisionRequest, type CanonicalDecisionRequest } from '@floway-dev/protocols/decision';

const { defineStage } = gatewayFactsFor<'decision'>();

export const createParseDecisionStage = (dialect: DecisionProtocol) =>
  defineStage({
    name: `decision.${dialect}.parse`,
    through: {
      request: {
        needs: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.body': required<Uint8Array | null>(),
          'serve.startedAt': required<number>(),
        },
        provides: {
          requestedModel: required<string>(),
          payload: required<CanonicalDecisionRequest>(),
        },
        consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
      },
    },
    async execute(facts, scope) {
      const {
        'http.url': _url,
        'http.method': _method,
        'http.body': body,
        'serve.startedAt': _startedAt,
        ...rest
      } = facts;
      const invalid = (message: string) => {
        scope.services.dump?.error('gateway');
        return { http: jsonHttpResponse(localHttpHead(400), openaiErrorPayload(message)) };
      };
      // Raw-number parsing preserves caller digits for same-dialect verbatim forwarding.
      const parsedBody = parseJsonRequestBody(body, { rawNumbers: true });
      if (!parsedBody.ok) return invalid('Decision request body must be valid JSON');

      let parsed: ReturnType<typeof parseDecisionRequest>;
      try {
        parsed = parseDecisionRequest(dialect, parsedBody.value);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return invalid(error.message);
      }

      scope.services.dump?.requestedModel(parsed.model);
      return await scope.next({
        ...rest,
        requestedModel: parsed.model,
        payload: parsed.request,
      });
    },
  });
