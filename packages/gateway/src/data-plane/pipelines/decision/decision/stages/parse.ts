import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { invalidRequestResponse } from '../../../common/lib/error-envelope.ts';
import { decisionFacts } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import {
  parseDecisionRequest,
  type CanonicalDecisionRequest,
  type ParsedDecisionRequest,
} from '@floway-dev/protocols/decision';

export const createDecisionParseStage = (dialect: DecisionProtocol) =>
  decisionFacts.defineStage({
    name: `parse:decision:${dialect}`,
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
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
        },
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
      },
    },
    execute: async (facts, scope) => {
      // Raw-number parsing keeps a caller's own digits so a same-dialect
      // forward re-emits `raw` verbatim without float normalization.
      const json = parseJsonBytes(facts['http.body'] ?? new Uint8Array(0), { preserveRawNumbers: true });
      if (!json.ok) {
        scope.services.dump?.error('gateway');
        return { http: invalidRequestResponse('Decision request body must be valid JSON') };
      }

      let parsed: ParsedDecisionRequest;
      try {
        parsed = parseDecisionRequest(dialect, json.value);
      } catch (error) {
        scope.services.dump?.error('gateway');
        return { http: invalidRequestResponse(error instanceof Error ? error.message : String(error)) };
      }

      scope.services.dump?.requestedModel(parsed.model);
      const {
        'http.url': _url,
        'http.method': _method,
        'http.body': _body,
        'serve.startedAt': _startedAt,
        ...rest
      } = facts;
      return await scope.next({
        ...rest,
        requestedModel: parsed.model,
        payload: parsed.request,
      });
    },
  });
