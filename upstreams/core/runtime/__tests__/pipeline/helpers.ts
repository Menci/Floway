import {
  compile,
  compose,
  createHostScope,
  type ExactKeySpec,
  type HostScope,
  type KeySpec,
  type PickSpec,
  type Pipeline,
  type Space,
  type SpaceTail,
} from '@floway-dev/pipeline';

export {
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../testing.ts';

export interface RunPipelineOptions<Res> {
  readonly signal?: AbortSignal;
  readonly onResponse?: (response: Res, host: HostScope, cancel: () => void) => void | Promise<void>;
}

export interface RunPipelineResult<Res> {
  readonly response: Res;
  readonly background: readonly PromiseSettledResult<unknown>[];
}

export const runPipeline = async <Req, Res, S>(
  pipeline: Pipeline<Req, Res, S>,
  request: Req,
  services: S,
  options: RunPipelineOptions<Res> = {},
): Promise<RunPipelineResult<Res>> => {
  const compiled = compile(pipeline);
  const bgTasks: Promise<unknown>[] = [];
  const controller = new AbortController();
  const host = createHostScope({
    signal: options.signal ?? controller.signal,
    waitUntil: promise => {
      bgTasks.push(promise);
    },
  });

  let call: Promise<Res> | null = null;
  let callCancelled = false;
  const cancelCall = (): void => {
    if (call !== null && !callCancelled) {
      callCancelled = true;
      host.cancel(call);
    }
  };
  let response!: Res;
  let completed = false;
  try {
    call = host.run(compiled, request, services);
    response = await call;
    if (options.onResponse !== undefined) await options.onResponse(response, host, cancelCall);
    completed = true;
  } finally {
    cancelCall();
    if (completed) {
      host.close();
    } else {
      try {
        host.close();
      } catch {
        // Preserve original error.
      }
    }
  }

  const background = await Promise.allSettled(bgTasks);
  return { response, background };
};

export const runTerminalStage = async <
  Req,
  Res,
  S,
  const ReqSpec extends ExactKeySpec<Req, ReqSpec>,
  const ResSpec extends ExactKeySpec<Res, ResSpec>,
>(options: {
  readonly space: Space<Req, Res, S>;
  readonly stage: SpaceTail<Req, Res, S>;
  readonly requestSpec: ReqSpec;
  readonly responseSpec: ResSpec;
  readonly request: PickSpec<Req, ReqSpec>;
  readonly services: S;
  readonly signal?: AbortSignal;
  readonly onResponse?: (response: PickSpec<Res, ResSpec>, host: HostScope, cancel: () => void) => void | Promise<void>;
}): Promise<RunPipelineResult<PickSpec<Res, ResSpec>>> => {
  const pipeline = compose({
    name: `test:${options.stage.name}`,
    spaces: [options.space as Space<any, any, S>],
    request: options.requestSpec as KeySpec<any>,
    response: options.responseSpec as KeySpec<any>,
    stages: [options.stage as SpaceTail<any, any, S>],
  }) as unknown as Pipeline<PickSpec<Req, ReqSpec>, PickSpec<Res, ResSpec>, S>;
  return await runPipeline(pipeline, options.request, options.services, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.onResponse === undefined ? {} : { onResponse: options.onResponse }),
  });
};
