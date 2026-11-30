import { readAzureUpstreamConfig } from '../../../config.ts';
import { azureHeaders, type AzureSurface, type SerializedAzureBody } from '../lib/http.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, type ProducerScope } from '@floway-dev/pipeline';
import {
  upstreamFactsFor,
  type ParsedResponse,
  type UpstreamModelSnapshot,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface AzurePreparedRequest<State = undefined> extends SerializedAzureBody {
  readonly url: string;
  readonly state: State;
}

export interface AzureDialOptions<Op extends UpstreamOperation, State = undefined> {
  readonly name: string;
  readonly surface?: AzureSurface;
  readonly prepare: (context: {
    readonly endpoint: string;
    readonly model: UpstreamModelSnapshot;
    readonly payload: UpstreamPayload<Op>;
  }) => Promise<AzurePreparedRequest<State>> | AzurePreparedRequest<State>;
  readonly parse: (context: {
    readonly http: HttpResponseFact | null;
    readonly failure: HttpStreamError | undefined;
    readonly state: State;
    readonly scope: ProducerScope<UpstreamServices>;
  }) => Promise<ParsedResponse<UpstreamOutcome<Op>>>;
}

export const createAzureDialStage = <Op extends UpstreamOperation, State = undefined>(
  options: AzureDialOptions<Op, State>,
) => {
  const prepareOutbound = async (facts: {
    readonly 'http.headers': HttpHeaders;
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModelSnapshot;
    readonly payload: UpstreamPayload<Op>;
  }) => {
    const { payload, ...rest } = facts;
    const { endpoint, apiKey } = readAzureUpstreamConfig(rest.upstream);
    const prepared = await options.prepare({ endpoint, model: rest.model, payload });
    const headers = azureHeaders(rest['http.headers'], apiKey, prepared.contentType, options.surface);
    return {
      outbound: {
        ...rest,
        'http.url': prepared.url,
        'http.method': 'POST',
        'http.headers': headers,
        'http.body': prepared.body,
      },
      state: prepared.state,
    };
  };

  return upstreamFactsFor<Op>().defineStage({
    name: options.name,
    through: {
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<Op>>(),
        },
        provides: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
        },
        consumes: ['payload'],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          'http.error': optional<HttpStreamError>(),
        },
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
        },
        consumes: ['http.error'],
      },
    },
    async execute(facts, scope) {
      const { outbound, state } = await prepareOutbound(facts);
      const { 'http.error': failure, ...answer } = await scope.next(outbound);
      const parsed = await options.parse({ http: answer.http, failure, state, scope });
      return { ...answer, http: parsed.http, outcome: parsed.outcome };
    },
  });
};
