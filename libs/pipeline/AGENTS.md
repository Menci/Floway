# Pipeline Package Layering

`@floway-dev/pipeline` is organized into two strict internal layers behind a
single public entrypoint (`src/index.ts`). `__tests__/` mirrors the production
layout (`__tests__/core/` for kernel tests; package-root `__tests__/` for outer
primitives).

## Layer 1: Pure Kernel (`src/core/`)

`src/core/` owns the domain-free typed pipeline kernel and must remain strictly
self-contained: it imports only from inside `src/core/` (enforced by
`no-restricted-imports` in the repository root `oxlint.config.ts`). It carries
no dependency on `Result`, `Stream`, `Secret`, `HttpHeaders`, log redaction,
`VITEST` environment detection, HTTP, AI protocols, or Floway business concepts.

- `core/spec.ts` — slot presence markers (`required`, `optional`, `dynamic`,
  `service`), `Space` / `Pipeline` / `CompiledPipeline` handles, and handoff
  typing primitives.
- `core/graph/` — `defineSpace` & `compose` (`space.ts`), `defineStep` /
  `defineBranch` / `defineTerminal` (`stage.ts`), internal IR (`ir.ts`), stage
  & branch types (`types.ts`), and whole-graph static validation (`compile.ts`).
- `core/resource.ts` — linear-custody `Resource<T>` handles, `carryResources`,
  and single-owner custody transfer/disposal mechanics.
- `core/scope.ts` — `Scope`, `HostScope`, `StageScope`, `CoreHostScopeOptions`,
  and `BackgroundErrorSource` contracts.
- `core/log.ts` — plain `LogLevel`, `LogEntry`, `LogSink`, `Logger`, and
  `createStageLogger` (returning a no-op logger when `onLog` is absent).
- `core/runtime/` — execution engine (`host.ts` with explicit `assertions:
  boolean`), `CancelNode` tree & call/resource custody (`custody.ts`), runtime
  contract checks (`assertions.ts`), and assertions-only deep freezing
  (`freeze.ts`).

## Layer 2: Outer Primitives (`src/`)

Top-level modules under `src/` layer composable primitives and host defaults
strictly on top of `src/core/`:

- `result.ts` — algebraic `Result<T, E>` (`Ok<T> | ([E] extends [never] ? never : Err<E>)`).
- `secret.ts` — opaque `Secret<T>` wrapper and explicit `unwrapSecret`.
- `headers.ts` — immutable `HttpHeaders` entry-list helpers integrated with `Secret<string>`.
- `stream.ts` — lazy single-channel `Stream<T, E>` (`createStream`,
  `CreateStreamOptions`, `isStream`, `transformStream`,
  `StreamTransformController`) built purely on `core/resource.ts`,
  internal `createScopedResource` (`core/runtime/host.ts`), `core/scope.ts`,
  and `result.ts`.
- `log.ts` — `Secret`-redacting `redactLogSink` and `defaultLogSink` layered
  over `core/log.ts`.
- `host.ts` — public `createHostScope` wrapping `core/runtime/host.ts` with
  automatic `VITEST` assertion enablement, `redactLogSink`, and default
  background-error logging.
- `index.ts` — single package export surface. Workspace consumers import
  exclusively from `@floway-dev/pipeline`.

## Lifecycle & Custody Model

- **Binary stage-boundary values**: Every value crossing a stage boundary is
  either synchronous immutable data or a linear-custody `Resource<T>` (such as
  `Stream<T, E>`). Post-stream side effects stay inside the owning stage via
  `scope.detach(...)`.
- **Package-private resource creation**: `createScopedResource` is an internal
  Layer 1 -> Layer 2 SPI; external callers construct `Resource<T>` handles
  solely through `createStream` and `transformStream`, keeping custody
  uniform.
- **Creation-time custody transfer (`moveResources` / `moveCalls`)**: Moving
  unopened `Resource<T>` handles or active child calls (`scope.next`,
  `scope.to.*`, `scope.run`) into a `Resource`'s child scope is permitted
  exclusively at creation time of that new `Resource`. Restricting moves to
  unopened handles at creation time keeps `CancelNode` parent-child topology
  exact, avoids mid-flight pull aliasing, validates all transfers before
  mutating custody, and cleans up moved custody via abnormal child-scope
  cleanup if `setup` throws.
- **Orthogonal custody verbs & explicit call cancellation**: `open`/`discard`
  operate exclusively on `Resource<T>`; `cancel` operates exclusively on child
  calls (`next`, `to.*`, `run`). Every non-continuation child call — including
  `scope.run()` calls and calls moved via `createStream(..., { moveCalls })` —
  requires explicit `cancel(call)` before normal exit, or exit leak checks
  throw. Abandoning live work always runs `cancel(call)` synchronously before
  `discard(resource)` so leaf I/O observes `signal.aborted === true` before
  drain runs.
- **Single cancellation authority & single stream exit path**: `scope.signal`
  (`signal.aborted`) is the sole cancellation authority. `Stream<T, E>` starts
  lazily on the first pull and drains active producers to native
  `{ done: true }` through normal iteration (without calling
  `iterator.return()`); disposing an unpulled stream skips starting the
  producer while still cancelling moved calls, discarding moved resources, and
  running any `onDisposeUnopened` hook.
- **Three independent panic domains (stage, stream, detached background)**:
  Expected failures and aborts travel as `Result<T, E>` values; `throw`
  unconditionally means panic. Stage and stream panics propagate strictly along
  explicit `await` dependency edges (`await call`, `await reader.next()`),
  while detached workers and severed background work route through host
  `waitUntil` and `onBackgroundError`.
- **Stream-closure memory hygiene**: The kernel clears `req` before `await`ing
  stage execution; streaming stages complete this contract by extracting only
  the scalar values needed during streaming before invoking `createStream` or
  `transformStream`.

## Rules

- Keep `src/core/` free of outer-primitive concepts; place new helpers that
  depend on `Result`, `Stream`, `Secret`, `HttpHeaders`, or runtime environment
  defaults in top-level `src/` modules.
- Keep stage-boundary values strictly binary: synchronous immutable data or
  linear-custody `Resource<T>` (register nested resources via `carryResources`
  for O(1) production discovery).
- Preserve `core/runtime/host.ts`'s explicit `assertions: boolean` entry so
  production-mode tests exercise `assertions: false` directly without test-only
  escape hatches.
- Mirror production placement under `__tests__/`: kernel tests live under
  `__tests__/core/{graph,runtime}/` and `__tests__/core/resource_test.ts`;
  outer-primitive tests live in `__tests__/{primitives,stream}_test.ts`.
