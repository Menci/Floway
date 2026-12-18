import {
  PROTOCOL_OPS,
  type ProtocolOp,
  type ProtocolOpMap,
} from '../ops.ts';
import type { OutboundWebSocketRequest } from '../websocket.ts';
import {
  defineStep,
  optional,
  required,
  type HttpHeaders,
  type OptionalSlot,
  type PickTypedSpec,
  type RequiredSlot,
  type TypedKeySpec,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import type { UpstreamModel, UpstreamSnapshot } from '@floway-dev/upstream-shared';

export type BuildWebSocketRequestInput<
  Op extends ProtocolOp,
  ExtraNeeds extends TypedKeySpec = Record<never, never>,
> = {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: ProtocolOpMap[Op]['request']['payload'];
  readonly headers: HttpHeaders;
} & PickTypedSpec<ExtraNeeds>;

export interface BuildWebSocketRequestStageOptions<
  Op extends ProtocolOp,
  ExtraNeeds extends TypedKeySpec = Record<never, never>,
  ExtraConsumes extends readonly (keyof ExtraNeeds & string)[] = readonly [],
> {
  readonly name?: string;
  readonly needs?: ExtraNeeds;
  readonly consumes?: ExtraConsumes;
  readonly build: (input: BuildWebSocketRequestInput<Op, ExtraNeeds>) => OutboundWebSocketRequest;
}

type BuildWebSocketRequestBaseNeeds<Op extends ProtocolOp> = {
  readonly upstream: RequiredSlot<UpstreamSnapshot>;
  readonly model: RequiredSlot<UpstreamModel>;
  readonly payload: RequiredSlot<ProtocolOpMap[Op]['request']['payload']>;
  readonly 'outbound.http.headers': OptionalSlot<HttpHeaders>;
};

// Pure synchronous outbound WebSocket request projection symmetric to
// `createBuildHttpRequestStage`. Upgrade metadata shares `outbound.http.url`
// and `outbound.http.headers` while the turn payload lives on
// `outbound.ws.message` with no synthetic HTTP method.
export const createBuildWebSocketRequestStage = <
  Op extends ProtocolOp,
  const ExtraNeeds extends TypedKeySpec = Record<never, never>,
  const ExtraConsumes extends readonly (keyof ExtraNeeds & string)[] = readonly [],
>(
  op: Op,
  options: BuildWebSocketRequestStageOptions<Op, ExtraNeeds, ExtraConsumes>,
) => {
  const stageName = options.name ?? `upstream:${PROTOCOL_OPS[op].slug}:build-ws-request`;
  const extraNeedKeys = options.needs === undefined ? [] : Object.keys(options.needs);
  const consumes = (options.consumes ?? []) as ExtraConsumes;
  const baseNeeds = {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<ProtocolOpMap[Op]['request']['payload']>(),
    'outbound.http.headers': optional<HttpHeaders>(),
  } as unknown as BuildWebSocketRequestBaseNeeds<Op>;
  const needs = (options.needs === undefined
    ? baseNeeds
    : { ...baseNeeds, ...options.needs }) as unknown as BuildWebSocketRequestBaseNeeds<Op> & ExtraNeeds;

  return defineStep({
    name: stageName,
    request: {
      needs,
      consumes,
      provides: {
        'outbound.http.url': required<string>(),
        'outbound.http.headers': required<HttpHeaders>(),
        'outbound.ws.message': required<HttpRequestBody>(),
      },
    },
    execute: async (req, scope) => {
      const reqRecord = req as Record<string, unknown>;
      const inputRecord: Record<string, unknown> = {
        upstream: reqRecord.upstream,
        model: reqRecord.model,
        payload: reqRecord.payload,
        headers: (reqRecord['outbound.http.headers'] as HttpHeaders | undefined) ?? [],
      };
      for (const key of extraNeedKeys) {
        if (Object.hasOwn(reqRecord, key)) {
          inputRecord[key] = reqRecord[key];
        }
      }
      const built = options.build(inputRecord as BuildWebSocketRequestInput<Op, ExtraNeeds>);

      const nextReq: Record<string, unknown> = {
        ...reqRecord,
        'outbound.http.url': built.url,
        'outbound.http.headers': built.headers,
        'outbound.ws.message': built.message,
      };
      for (const key of consumes) {
        delete nextReq[key];
      }
      return await scope.next(nextReq as Parameters<typeof scope.next>[0]);
    },
  });
};
