import { jsonErrorHttpResponse } from '../lib/http-response.ts';
import type { GatewayServices, InboundHttpRequestBody, InboundHttpResponseValue } from '../space.ts';
import { createResolveCandidatesStage } from './resolve-candidates.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import { LazyTextBlobError } from '@floway-dev/json-shared';
import {
  defineBranch,
  defineStep,
  getHeader,
  required,
  service,
  type Err,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  operationOk,
  UpstreamContractError,
  type OperationError,
  type OperationOk,
  type ProtocolOpMap,
  type UpstreamModel,
} from '@floway-dev/upstream';

type WireBody = Record<string, unknown>;
type ScalarOperation = {
  [Op in keyof ProtocolOpMap]: ProtocolOpMap[Op]['response'] extends { raw: WireBody } ? Op : never;
}[keyof ProtocolOpMap];

type PayloadOf<Op extends ScalarOperation> = ProtocolOpMap[Op]['request']['payload'];
type Parsed<Op extends ScalarOperation> = { model: string; request: PayloadOf<Op> };

export const createScalarDialect = <Op extends ScalarOperation, Protocol extends string>(options: {
  kind: Op;
  source: NoInfer<Protocol>;
  target: (model: UpstreamModel) => { protocol: Protocol };
  supports: (candidate: GatewayModelCandidate) => boolean;
  parse: (
    body: InboundHttpRequestBody,
    headers: HttpHeaders,
    services: GatewayServices,
  ) => Parsed<Op> | Promise<Parsed<Op>>;
  inputError: (message: string) => ProtocolOpMap[Op]['error'];
  reject: (status: number, message: string) => Err<OperationError<ProtocolOpMap[Op]['error']>>;
  incompatible: (target: Protocol, payload: PayloadOf<Op>) => string | null;
  blocked?: (body: ProtocolOpMap[Op]['response']) => string | undefined;
  render: (
    target: Protocol,
    body: ProtocolOpMap[Op]['response'],
    payload: PayloadOf<Op>,
  ) => WireBody;
}) => {
  type Payload = PayloadOf<Op>;
  type Canonical = ProtocolOpMap[Op]['response'];
  type Failure = OperationError<ProtocolOpMap[Op]['error']>;
  const prefix = `gateway:${options.kind}:${options.source}`;

  const parse = defineStep({
    name: `${prefix}:parse-http`,
    services: service<GatewayServices>(),
    request: {
      needs: {
        'inbound.http.url': required<string>(),
        'inbound.http.method': required<string>(),
        'inbound.http.headers': required<HttpHeaders>(),
        'inbound.http.body': required<InboundHttpRequestBody>(),
      },
      consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
      provides: { modelId: required<string>(), payload: required<Payload>() },
    },
    shortCircuit: { 'inbound.http.response': required<InboundHttpResponseValue>() },
    execute: async (req, scope) => {
      const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': body, ...rest } = req;
      let parsed: Parsed<Op>;
      try {
        parsed = await options.parse(body, rest['inbound.http.headers'], scope.services);
      } catch (cause) {
        if (cause instanceof LazyTextBlobError) throw cause;
        scope.services.dump?.error('gateway');
        return jsonErrorHttpResponse(400, options.inputError(cause instanceof Error ? cause.message : String(cause)));
      }
      return await scope.next({ ...rest, modelId: parsed.model, payload: parsed.request });
    },
  });

  const resolve = createResolveCandidatesStage({
    kind: options.kind,
    supports: options.supports,
    missingModelError: id => options.reject(404, `Model ${id} is not available on any configured upstream.`),
    unsupportedModelError: id => options.reject(400, `Model ${id} does not support ${options.kind}.`),
  });

  const filter = defineStep({
    name: `${prefix}:filter-candidates`,
    services: service<GatewayServices>(),
    request: {
      needs: { candidates: required<readonly GatewayModelCandidate[]>(), payload: required<Payload>() },
      provides: { candidates: required<readonly GatewayModelCandidate[]>() },
    },
    shortCircuit: { response: required<Result<never, Failure>>() },
    execute: async (req, scope) => {
      const reasons = new Set<string>();
      const compatibility = new Map<Protocol, string | null>();
      const candidates = req.candidates.filter(({ model }) => {
        const { protocol } = options.target(model);
        let reason = compatibility.get(protocol);
        if (reason === undefined) {
          reason = options.incompatible(protocol, req.payload);
          compatibility.set(protocol, reason);
        }
        if (reason !== null) reasons.add(reason);
        return reason === null;
      });
      if (candidates.length) return await scope.next({ ...req, candidates });
      scope.services.dump?.error('gateway');
      const id = req.candidates[0]!.model.id;
      return {
        response: options.reject(400, `Model ${id} does not support this ${options.kind} request: ${[...reasons].join('; ')}.`),
      };
    },
  });

  // The target has already metered a successful response. A render failure
  // must halt failover so that we never bill a second attempt for it.
  const translate = defineBranch({
    name: `${prefix}:translate-response`,
    request: { model: required<UpstreamModel>(), payload: required<Payload>() },
    to: {
      target: {
        response: {
          needs: { response: required<Result<OperationOk<Canonical>, Failure>>() },
          provides: { response: required<Result<OperationOk<WireBody>, Failure>>() },
        },
      },
    },
    execute: async (req, scope) => {
      const { protocol } = options.target(req.model);
      const result = await scope.to.target(req);
      if (!result.response.ok) return { ...result, response: result.response };
      const { head, body } = result.response.value;
      if (protocol === options.source) return { ...result, response: operationOk(head, body.raw) };
      const blocked = options.blocked?.(body);
      if (blocked !== undefined) return { ...result, response: options.reject(400, blocked) };
      try {
        return { ...result, response: operationOk(head, options.render(protocol, body, req.payload)) };
      } catch (cause) {
        throw new UpstreamContractError(cause instanceof Error ? cause.message : String(cause), {
          status: head.status,
          contentType: getHeader(head.headers, 'content-type') ?? null,
          bodySnippet: '',
          headers: head.headers,
          cause,
        });
      }
    },
  });
  return { source: options.source, parse, resolve, filter, translate };
};
