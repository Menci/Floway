import type { OpenAIResponsesAction } from '../ops.ts';
import type { UpstreamServices } from '../space.ts';
import {
  defineStep,
  required,
  service,
  type RequiredSlot,
} from '@floway-dev/pipeline';
import {
  loadAllLazyText,
  type TextValue,
} from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export interface LoadLazyPayloadInPlaceOptions {
  readonly name: string;
  readonly when: (req: {
    readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
    readonly action: OpenAIResponsesAction;
  }) => boolean;
  readonly into?: never;
}

export interface LoadLazyPayloadIntoOptions<TTarget extends string> {
  readonly name: string;
  readonly into: TTarget;
  readonly when?: never;
}

const createInPlaceLoadStage = (options: LoadLazyPayloadInPlaceOptions) =>
  defineStep({
    name: options.name,
    services: service<UpstreamServices>(),
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
        action: required<OpenAIResponsesAction>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      },
    },
    execute: async (req, scope) => {
      if (!options.when(req)) {
        return await scope.next(req);
      }
      return await scope.next({
        ...req,
        payload: await loadAllLazyText(req.payload, scope.services.fileStore),
      });
    },
  });

const createIntoSlotLoadStage = <const TTarget extends string>(
  options: LoadLazyPayloadIntoOptions<TTarget>,
) =>
  defineStep({
    name: options.name,
    services: service<UpstreamServices>(),
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      },
      provides: {
        [options.into]: required<CanonicalOpenAIResponsesPayload>(),
      } as Record<TTarget, RequiredSlot<CanonicalOpenAIResponsesPayload>>,
    },
    execute: async (req, scope) => {
      const loaded = await loadAllLazyText(req.payload, scope.services.fileStore);
      return await scope.next({
        ...req,
        [options.into]: loaded,
      } as Parameters<typeof scope.next>[0]);
    },
  });

export function createLoadLazyPayloadStage(
  options: LoadLazyPayloadInPlaceOptions,
): ReturnType<typeof createInPlaceLoadStage>;
export function createLoadLazyPayloadStage<const TTarget extends string>(
  options: LoadLazyPayloadIntoOptions<TTarget>,
): ReturnType<typeof createIntoSlotLoadStage<TTarget>>;
export function createLoadLazyPayloadStage(
  options: LoadLazyPayloadInPlaceOptions | LoadLazyPayloadIntoOptions<string>,
) {
  return options.into !== undefined
    ? createIntoSlotLoadStage(options)
    : createInPlaceLoadStage(options);
}
