import { gatewayOperationFacts, type SelectedCandidate } from '../../../common/facts.ts';
import { encodeUtf8, parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { renderProtocolError } from '../../../common/lib/errors.ts';
import { mergeForwardedHttpHeaders } from '../../../common/lib/headers.ts';
import { getHeader, type HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import {
  parseDecisionResponse,
  renderDecisionResponse,
} from '@floway-dev/protocols/decision';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const createDecisionEncodeStage = (dialect: DecisionProtocol) =>
  gatewayOperationFacts<'decision'>().defineStage({
    name: `decision:${dialect}:encode`,
    through: {
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'decision'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
        },
        provides: {
          http: required<HttpResponseFact | null>(),
        },
        consumes: ['outcome'],
      },
    },
    execute: async (facts, scope) => {
      const back = await scope.next(facts);
      const { outcome, ...rest } = back;

      if (outcome.kind === 'error') {
        if (scope.signal.aborted) {
          return {
            ...rest,
            http: {
              status: 499,
              headers: [],
              body: new Uint8Array(),
              startedAt: back.http?.startedAt ?? performance.now(),
            },
          };
        }
        scope.services.dump?.error(
          outcome.error.source === 'upstream' ? 'upstream' : 'gateway',
          back.selectedCandidate?.upstream.id,
        );
        const rendered = renderProtocolError(outcome.error, back.http, 'openai');
        return {
          ...rest,
          http: {
            status: rendered.status,
            headers: rendered.headers,
            body: rendered.body,
            startedAt: back.http?.startedAt ?? performance.now(),
          },
        };
      }

      if (outcome.kind !== 'result') {
        throw new Error('Decision upstream returned an unexpected streaming outcome');
      }

      const targetProtocol = back.selectedCandidate?.model.decisionTarget?.protocol;
      if (targetProtocol === undefined || targetProtocol === dialect) {
        const contentType = (back.http !== null ? getHeader(back.http.headers, 'content-type') : undefined)
          ?? 'application/json';
        return {
          ...rest,
          http: {
            status: back.http?.status ?? 200,
            headers: mergeForwardedHttpHeaders([['content-type', contentType]], back.http?.headers),
            body: outcome.value,
            startedAt: back.http?.startedAt ?? performance.now(),
          },
        };
      }

      // Raw-number parsing keeps each probability's source token so a
      // cross-dialect render writes the exact digits back unchanged.
      const parsedJson = parseJsonBytes(outcome.value, { preserveRawNumbers: true });
      if (!parsedJson.ok) {
        throw new Error(`Invalid upstream decision JSON response: ${parsedJson.message}`);
      }
      const canonical = parseDecisionResponse(targetProtocol, parsedJson.value);
      const rendered = renderDecisionResponse(dialect, canonical);

      return {
        ...rest,
        http: {
          status: back.http?.status ?? 200,
          headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers),
          body: encodeUtf8(JSON.stringify(rendered)),
          startedAt: back.http?.startedAt ?? performance.now(),
        },
      };
    },
  });
