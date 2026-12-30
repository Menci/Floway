import type { GatewayServices } from '../space.ts';
import {
  carryResources,
  createStream,
  defineBranch,
  dynamic,
  isStream,
  ok,
  optional,
  required,
  service,
  type CompiledPipeline,
  type Err,
  type HttpHeaders,
  type StageScope,
} from '@floway-dev/pipeline';
import {
  PROTOCOL_OPS,
  upstreamRegistry,
  type OperationError,
  type OperationResponse,
  type ProtocolError,
  type ProtocolOp,
  type ProtocolOperationResult,
  type ProtocolOpMap,
  type UpstreamModel,
  type UpstreamPipeline,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export type UpstreamBranchRequest<Op extends ProtocolOp> =
  & {
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModel;
    readonly 'inbound.http.headers': HttpHeaders;
  }
  & ProtocolOpMap[Op]['request'];

type UpstreamDispatchTestRequest<Op extends ProtocolOp> =
  & {
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModel;
    readonly 'inbound.http.headers': HttpHeaders;
  }
  & ProtocolOpMap[Op]['request'];

type UpstreamDispatchTestResponse<Op extends ProtocolOp> = {
  readonly response: ProtocolOperationResult<Op>;
  readonly 'outbound.dialStartedAt'?: number;
};

export type UpstreamDispatchTestHandler<Op extends ProtocolOp = ProtocolOp> = (
  req: UpstreamDispatchTestRequest<Op>,
  scope: StageScope<GatewayServices>,
) => Promise<UpstreamDispatchTestResponse<Op>>;

export type UpstreamDispatchTestOverrides = ReadonlyMap<
  string,
  Partial<{ readonly [Op in ProtocolOp]: UpstreamDispatchTestHandler<Op> }>
>;

let testOverrides: UpstreamDispatchTestOverrides | null = null;

// Test-only override hook: redirects statically compiled `dispatch-upstream`
// stages (including nested sub-requests such as `alphaSearch` and
// `openaiImages*`) to stub handlers without re-compiling production pipelines.
export const setDispatchUpstreamOverridesForTesting = (
  overrides: UpstreamDispatchTestOverrides | null,
): UpstreamDispatchTestOverrides | null => {
  const previous = testOverrides;
  testOverrides = overrides;
  return previous;
};

export interface CompiledUpstreamBranch<Op extends ProtocolOp> {
  readonly pipeline: CompiledPipeline<
    UpstreamBranchRequest<Op>,
    OperationResponse<Op>,
    UpstreamServices
  >;
  readonly requestKeys: readonly string[];
}

export type DynamicUpstreamBranchResolver = <Op extends ProtocolOp>(
  op: Op,
  kind: string,
) => CompiledUpstreamBranch<Op> | undefined;

let dynamicBranchResolver: DynamicUpstreamBranchResolver | null = null;

// Registers `compiled.ts`'s per-op branch compiler without introducing a
// `dispatch-upstream.ts` -> `compiled.ts` circular import.
export const setDynamicUpstreamBranchResolver = (
  resolver: DynamicUpstreamBranchResolver | null,
): void => {
  dynamicBranchResolver = resolver;
};

export type BakedUpstreamOpTargets = ReadonlyMap<
  ProtocolOp,
  ReadonlyMap<string, UpstreamPipeline<any, UpstreamServices>>
>;

type BakedUpstreamOpObserver = (
  op: ProtocolOp,
  targets: Readonly<Record<string, UpstreamPipeline<any, UpstreamServices>>>,
) => void;

let bakedUpstreamOpObserver: BakedUpstreamOpObserver | null = null;

// Captures every `(op -> targets)` snapshot baked into `scope.to` while a
// synchronous `compile()` runs inside `compiled.ts`.
export const captureBakedUpstreamOps = <T>(
  fn: () => T,
): { readonly result: T; readonly bakedOps: BakedUpstreamOpTargets } => {
  const bakedOps = new Map<ProtocolOp, ReadonlyMap<string, UpstreamPipeline<any, UpstreamServices>>>();
  const previous = bakedUpstreamOpObserver;
  bakedUpstreamOpObserver = (op, targets) => {
    bakedOps.set(op, new Map(Object.entries(targets)));
  };
  try {
    return { result: fn(), bakedOps };
  } finally {
    bakedUpstreamOpObserver = previous;
  }
};

const buildUpstreamTargetsForOp = <Op extends ProtocolOp>(
  op: Op,
): Readonly<Record<string, UpstreamPipeline<Op, UpstreamServices>>> => {
  const registrations = upstreamRegistry.list();
  if (registrations.length === 0) {
    throw new Error(`upstreamRegistry is empty when composing dispatch-upstream for "${op}"`);
  }
  const targets: Record<string, UpstreamPipeline<Op, UpstreamServices>> = {};
  for (const registration of registrations) {
    const pipeline = registration.pipelines[op];
    if (pipeline !== undefined) {
      targets[registration.kind] = pipeline;
    }
  }
  bakedUpstreamOpObserver?.(op, targets);
  return targets;
};

// Internal single-op dynamic branch stage used exclusively by `compiled.ts`
// to build per-op `CompiledUpstreamBranch<Op>` snapshots for lazy plugin
// activation without duplicating `outbound.dialStartedAt` outside this
// allowlisted module.
export const createUpstreamBranchDispatchStage = <Op extends ProtocolOp>(op: Op) =>
  defineBranch({
    name: `gateway:${PROTOCOL_OPS[op].slug}:upstream-branch-dispatch`,
    services: service<UpstreamServices>(),
    request: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      'inbound.http.headers': required<HttpHeaders>(),
    },
    shortCircuit: {
      response: required<ProtocolOperationResult<Op>>(),
      'outbound.dialStartedAt': optional<number>(),
    },
    to: dynamic({
      response: {
        needs: {
          response: required<ProtocolOperationResult<Op>>(),
          'outbound.dialStartedAt': optional<number>(),
        },
      },
    }),
    execute: async (req, scope) => {
      const target = scope.to[req.upstream.kind];
      if (target === undefined) {
        throw new Error(`Compiled upstream branch missing kind "${req.upstream.kind}" for "${op}"`);
      }
      return await target(req);
    },
  }).to(() => buildUpstreamTargetsForOp(op));

const projectBranchRequest = <Op extends ProtocolOp>(
  rawReq: Record<string, unknown>,
  requestKeys: readonly string[],
): UpstreamBranchRequest<Op> => {
  const projected: Record<string, unknown> = {};
  for (const key of requestKeys) {
    if (Object.hasOwn(rawReq, key)) {
      projected[key] = rawReq[key];
    }
  }
  return projected as unknown as UpstreamBranchRequest<Op>;
};

// Routes upstream execution strictly through registered upstream pipelines in
// `upstreamRegistry` so gateway data-plane stays decoupled from concrete
// `@floway-dev/upstream-*` packages. Callers inject their protocol error
// builder so this branch carries zero protocol-specific error shapes.
export const createDispatchUpstreamStage = <Op extends ProtocolOp>(
  op: Op,
  options: {
    readonly unsupportedUpstreamError: (upstreamKind: string) => Err<OperationError<ProtocolError<Op>>>;
  },
) =>
  defineBranch({
    name: `gateway:${PROTOCOL_OPS[op].slug}:dispatch-upstream`,
    services: service<GatewayServices>(),
    request: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      'inbound.http.headers': required<HttpHeaders>(),
    },
    shortCircuit: {
      response: required<ProtocolOperationResult<Op>>(),
      'outbound.dialStartedAt': optional<number>(),
    },
    to: dynamic({
      response: {
        needs: {
          response: required<ProtocolOperationResult<Op>>(),
          'outbound.dialStartedAt': optional<number>(),
        },
      },
    }),
    execute: async (req, scope) => {
      if (testOverrides !== null) {
        const handler = testOverrides.get(req.upstream.kind)?.[op] as
          | UpstreamDispatchTestHandler<Op>
          | undefined;
        if (handler === undefined) {
          return { response: options.unsupportedUpstreamError(req.upstream.kind) };
        }
        await scope.services.evictMismatchedOutboundWebSocket?.({
          upstreamId: req.upstream.id,
          upstreamVersion: req.upstream.version,
          op,
        });
        const res = await handler(req as UpstreamDispatchTestRequest<Op>, scope);
        if (!res.response.ok) {
          scope.services.dump?.markUpstreamAttemptError(req.upstream.id);
        }
        return res;
      }

      const withUpstreamKind = scope.services.withUpstreamKind;
      if (withUpstreamKind === undefined) {
        const target = scope.to[req.upstream.kind];
        if (target === undefined) {
          return { response: options.unsupportedUpstreamError(req.upstream.kind) };
        }
        await scope.services.evictMismatchedOutboundWebSocket?.({
          upstreamId: req.upstream.id,
          upstreamVersion: req.upstream.version,
          op,
        });
        const res = await target(req);
        if (!res.response.ok) {
          scope.services.dump?.markUpstreamAttemptError(req.upstream.id);
        }
        return res;
      }

      return await withUpstreamKind(req.upstream.kind, async () => {
        if (dynamicBranchResolver === null) {
          throw new Error('Dynamic upstream branch resolver not initialized');
        }
        const branch = dynamicBranchResolver(op, req.upstream.kind);
        if (branch === undefined) {
          return { response: options.unsupportedUpstreamError(req.upstream.kind) };
        }
        await scope.services.evictMismatchedOutboundWebSocket?.({
          upstreamId: req.upstream.id,
          upstreamVersion: req.upstream.version,
          op,
        });
        const call = scope.run(
          branch.pipeline,
          projectBranchRequest<Op>(req as Record<string, unknown>, branch.requestKeys),
          scope.services,
        );
        let res: OperationResponse<Op>;
        try {
          res = await call;
        } catch (error) {
          scope.cancel(call);
          throw error;
        }
        if (!res.response.ok) {
          scope.services.dump?.markUpstreamAttemptError(req.upstream.id);
          scope.cancel(call);
          return res;
        }
        const innerBody = res.response.value.body;
        if (!isStream(innerBody)) {
          scope.cancel(call);
          return res;
        }
        // Move custody of the sub-pipeline call (and its transferred stream)
        // into a pass-through stream that captures only `innerBody` and `call`
        // so request payloads remain eligible for GC on stage return.
        const wrappedStream = createStream(
          scope,
          producer => (async function* () {
            const reader = producer.open(innerBody);
            try {
              for await (const item of reader) {
                yield item;
              }
            } finally {
              producer.cancel(call);
              reader.discard();
            }
          })(),
          { moveCalls: [call] },
        );
        const wrappedResponse = carryResources(
          ok({
            ...res.response.value,
            body: wrappedStream,
          }),
          wrappedStream,
        ) as ProtocolOperationResult<Op>;
        return {
          ...(res['outbound.dialStartedAt'] === undefined
            ? {}
            : { 'outbound.dialStartedAt': res['outbound.dialStartedAt'] }),
          response: wrappedResponse,
        };
      });
    },
  }).to(() => buildUpstreamTargetsForOp(op));
