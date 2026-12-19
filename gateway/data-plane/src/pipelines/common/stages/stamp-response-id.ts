import {
  createStream,
  defineStep,
  isStream,
  ok,
  required,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  operationOk,
  PROTOCOL_OPS,
  type OperationStreamError,
  type ProtocolOperationResult,
  type ProtocolScalarResponse,
  type ProtocolStreamEvent,
  type ProtocolStreamOp,
} from '@floway-dev/upstream';

type StampScalarOptions<Op extends ProtocolStreamOp> = [ProtocolScalarResponse<Op>] extends [never]
  ? { readonly stampScalar?: never }
  : { readonly stampScalar: (scalar: ProtocolScalarResponse<Op>, id: string) => ProtocolScalarResponse<Op> };

export type StampResponseIdStageOptions<Op extends ProtocolStreamOp> = {
  readonly name?: string;
  readonly generateId: () => string;
  readonly stampEvent: (event: ProtocolStreamEvent<Op>, id: string) => ProtocolStreamEvent<Op>;
} & StampScalarOptions<Op>;

const wrapStampedStream = <TEvent>(
  scope: StageScope<unknown>,
  source: Stream<TEvent, OperationStreamError>,
  id: string,
  stampEvent: (event: TEvent, id: string) => TEvent,
): Stream<TEvent, OperationStreamError> =>
  createStream(scope, producer =>
    (async function* (): AsyncGenerator<Result<TEvent, OperationStreamError>> {
      const reader = producer.open(source);
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const stamped = stampEvent(item.value, id);
          yield stamped === item.value ? item : ok(stamped);
        }
      } finally {
        reader.discard();
      }
    })(), { moveResources: [source] });

// One client response can span failover, cross-protocol translation, or hosted
// tool loops, so the route egress stamps a single Floway-owned response id onto
// every non-error frame (and scalar body) before collection, SSE framing, and
// dump archiving.
export const createStampResponseIdStage = <Op extends ProtocolStreamOp>(
  op: Op,
  options: StampResponseIdStageOptions<Op>,
) => {
  const stageName = options.name ?? `gateway:${PROTOCOL_OPS[op].slug}:stamp-response-id`;
  const { generateId, stampEvent, stampScalar } = options;

  const finishExecute = async <TRes extends { readonly response: ProtocolOperationResult<Op> }>(
    call: Promise<TRes>,
    scope: StageScope<unknown>,
  ): Promise<TRes> => {
    const res = await call;
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const id = generateId();
    if (isStream(body)) {
      const stamped = wrapStampedStream(
        scope,
        body as Stream<ProtocolStreamEvent<Op>, OperationStreamError>,
        id,
        stampEvent,
      );
      return {
        ...res,
        response: operationOk(head, stamped) as ProtocolOperationResult<Op>,
      };
    }
    if (stampScalar === undefined) {
      throw new Error(`${stageName}: expected stream response`);
    }
    return {
      ...res,
      response: operationOk(
        head,
        stampScalar(body as ProtocolScalarResponse<Op>, id),
      ) as ProtocolOperationResult<Op>,
    };
  };

  return defineStep({
    name: stageName,
    response: {
      needs: { response: required<ProtocolOperationResult<Op>>() },
      provides: { response: required<ProtocolOperationResult<Op>>() },
    },
    // Synchronous trampoline drops `req` from the stack before awaiting
    // downstream I/O so request payloads stay eligible for GC.
    execute: (req, scope) => finishExecute(scope.next(req), scope),
  });
};
