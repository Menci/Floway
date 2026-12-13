import type { OpenAIResponsesAction } from '../ops.ts';
import type { UpstreamServices } from '../space.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import { inlineAllLazyText, type TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

// Inlines every `LazyText` value in `req.payload`, updating both `payload` and
// the pure-string `inlinedPayload` slot to the same object reference so
// downstream stages receive compile-time string payloads without retaining a
// stale lazy copy.
export const createInlineOpenAIResponsesPayloadStage = (name: string) =>
  defineStep({
    name,
    services: service<UpstreamServices>(),
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
        inlinedPayload: required<CanonicalOpenAIResponsesPayload>(),
      },
    },
    execute: async (req, scope) => {
      const inlinedPayload = await inlineAllLazyText(req.payload, scope.services.fileStore);
      return await scope.next({
        ...req,
        payload: inlinedPayload,
        inlinedPayload,
      });
    },
  });

// Conditionally inlines `req.payload` in place when `when(req)` returns true,
// leaving non-matching actions free of `FileStore` reads.
export const createInlineOpenAIResponsesPayloadWhenStage = (options: {
  readonly name: string;
  readonly when: (req: {
    readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
    readonly action: OpenAIResponsesAction;
  }) => boolean;
}) =>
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
      if (!options.when(req)) return await scope.next(req);
      const payload = await inlineAllLazyText(req.payload, scope.services.fileStore);
      return await scope.next(payload === req.payload ? req : { ...req, payload });
    },
  });
