import type { OutboundHttpRequest } from '../../http/types.ts';
import type { UpstreamModel } from '../../model.ts';
import type { UpstreamSnapshot } from '../../record.ts';
import {
  PROTOCOL_OPS,
  type OpenAIResponsesAction,
  type ProtocolOp,
  type ProtocolOpMap,
} from '../ops.ts';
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

type BuildHttpRequestOpExtraInput<Op extends ProtocolOp> = Op extends 'openaiResponses'
  ? { readonly action: OpenAIResponsesAction }
  : Record<never, never>;

type BuildHttpRequestOpExtraNeeds<Op extends ProtocolOp> = Op extends 'openaiResponses'
  ? { readonly action: RequiredSlot<OpenAIResponsesAction> }
  : Record<never, never>;

export type BuildHttpRequestInput<
  Op extends ProtocolOp,
  ExtraNeeds extends TypedKeySpec = Record<never, never>,
> = {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: ProtocolOpMap[Op]['request']['payload'];
  readonly headers: HttpHeaders;
} & BuildHttpRequestOpExtraInput<Op> & PickTypedSpec<ExtraNeeds>;

export interface BuildHttpRequestStageOptions<
  Op extends ProtocolOp,
  ExtraNeeds extends TypedKeySpec = Record<never, never>,
  ExtraConsumes extends readonly (keyof ExtraNeeds & string)[] = readonly [],
> {
  readonly name?: string;
  readonly needs?: ExtraNeeds;
  readonly consumes?: ExtraConsumes;
  readonly build: (input: BuildHttpRequestInput<Op, ExtraNeeds>) => OutboundHttpRequest;
}

type BuildHttpRequestBaseNeeds<Op extends ProtocolOp> = {
  readonly upstream: RequiredSlot<UpstreamSnapshot>;
  readonly model: RequiredSlot<UpstreamModel>;
  readonly payload: RequiredSlot<ProtocolOpMap[Op]['request']['payload']>;
  readonly 'outbound.http.headers': OptionalSlot<HttpHeaders>;
} & BuildHttpRequestOpExtraNeeds<Op>;

// Pure synchronous outbound HTTP request projection with one static port
// signature per stage instance. `build` must produce a complete absolute
// `outbound.http.url` alongside method, headers, and body; optional `needs`
// and `consumes` declare provider-private Space keys read or consumed during
// projection while async I/O, auth, retries, validation, and response
// transforms compose as separate atomic stages.
export const createBuildHttpRequestStage = <
  Op extends ProtocolOp,
  const ExtraNeeds extends TypedKeySpec = Record<never, never>,
  const ExtraConsumes extends readonly (keyof ExtraNeeds & string)[] = readonly [],
>(
  op: Op,
  options: BuildHttpRequestStageOptions<Op, ExtraNeeds, ExtraConsumes>,
) => {
  const stageName = options.name ?? `upstream:${PROTOCOL_OPS[op].slug}:build-http-request`;
  const extraNeedKeys = options.needs === undefined ? [] : Object.keys(options.needs);
  const consumes = (options.consumes ?? []) as ExtraConsumes;
  const baseNeeds = {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<ProtocolOpMap[Op]['request']['payload']>(),
    'outbound.http.headers': optional<HttpHeaders>(),
    ...(op === 'openaiResponses' ? { action: required<OpenAIResponsesAction>() } : {}),
  } as unknown as BuildHttpRequestBaseNeeds<Op>;
  const needs = (options.needs === undefined
    ? baseNeeds
    : { ...baseNeeds, ...options.needs }) as unknown as BuildHttpRequestBaseNeeds<Op> & ExtraNeeds;

  return defineStep({
    name: stageName,
    request: {
      needs,
      consumes,
      provides: {
        'outbound.http.url': required<string>(),
        'outbound.http.method': required<string>(),
        'outbound.http.headers': required<HttpHeaders>(),
        'outbound.http.body': required<HttpRequestBody>(),
      },
    },
    execute: async (req, scope) => {
      const reqRecord = req as Record<string, unknown>;
      const inputRecord: Record<string, unknown> = {
        upstream: reqRecord.upstream,
        model: reqRecord.model,
        payload: reqRecord.payload,
        headers: (reqRecord['outbound.http.headers'] as HttpHeaders | undefined) ?? [],
        ...(op === 'openaiResponses' ? { action: reqRecord.action } : {}),
      };
      for (const key of extraNeedKeys) {
        if (Object.hasOwn(reqRecord, key)) {
          inputRecord[key] = reqRecord[key];
        }
      }
      const built = options.build(inputRecord as BuildHttpRequestInput<Op, ExtraNeeds>);

      const nextReq: Record<string, unknown> = {
        ...reqRecord,
        'outbound.http.url': built.url,
        'outbound.http.method': built.method,
        'outbound.http.headers': built.headers,
        'outbound.http.body': built.body,
      };
      for (const key of consumes) {
        delete nextReq[key];
      }
      return await scope.next(nextReq as Parameters<typeof scope.next>[0]);
    },
  });
};
