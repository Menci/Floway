# Pipeline Package Layering

`@floway-dev/pipeline` is organized into two strict internal layers behind a
single public entrypoint (`src/index.ts`). `__tests__/` mirrors the production
layout (`__tests__/core/` for kernel tests; package-root `__tests__/` for outer
primitives).

## Layer 1: Pure Kernel (`src/core/`)

`src/core/` owns the domain-free typed pipeline kernel and must remain strictly
self-contained: it imports only from inside `src/core/` (enforced by
`no-restricted-imports` in the repository root `eslint.config.ts`). It carries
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
  `transformStream`, `isStream`) built purely on `core/resource.ts`,
  `core/scope.ts`, and `result.ts`.
- `log.ts` — `Secret`-redacting `redactLogSink` and `defaultLogSink` layered
  over `core/log.ts`.
- `host.ts` — public `createHostScope` wrapping `core/runtime/host.ts` with
  automatic `VITEST` assertion enablement, `redactLogSink`, and default
  background-error logging.
- `index.ts` — single package export surface. Workspace consumers import
  exclusively from `@floway-dev/pipeline`.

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
