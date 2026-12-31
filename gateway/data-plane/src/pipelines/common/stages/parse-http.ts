import { jsonErrorHttpResponse } from '../lib/http-response.ts';
import type { GatewayServices, InboundHttpRequestBody, InboundHttpResponseValue } from '../space.ts';
import { defineStep, required, service, type PickTypedSpec, type TypedKeySpec } from '@floway-dev/pipeline';

type ParsedFields<Fields extends TypedKeySpec> = PickTypedSpec<Fields> & {
  readonly 'inbound.http.url'?: never;
  readonly 'inbound.http.method'?: never;
  readonly 'inbound.http.body'?: never;
  readonly error?: never;
};

export const createParseHttpStage = <const Fields extends TypedKeySpec>(
  name: string,
  provides: Fields,
  parse: (body: InboundHttpRequestBody) => ParsedFields<NoInfer<Fields>> | { readonly error: unknown },
) => defineStep({
  name,
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.url': required<string>(),
      'inbound.http.method': required<string>(),
      'inbound.http.body': required<InboundHttpRequestBody>(),
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides,
  },
  shortCircuit: { 'inbound.http.response': required<InboundHttpResponseValue>() },
  execute: async (req, scope) => {
    const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': body, ...rest } = req;
    const fields = parse(body);
    if ('error' in fields) {
      scope.services.dump?.error('gateway');
      return jsonErrorHttpResponse(400, fields.error);
    }
    // All needs were consumed. The remaining handoff is the declared output
    // plus the opaque request passthrough, which TypeScript cannot reduce for generic Fields.
    return await scope.next({ ...rest, ...fields } as Parameters<typeof scope.next>[0]);
  },
});
