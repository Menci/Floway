import type { OpenAIResponsesAction } from '../ops.ts';
import type { UpstreamServices } from '../space.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import { unspillAllLazyText, type TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

// Unspills every `LazyText` value in `req.payload`, updating both `payload` and
// the pure-string `'payload.unspilled'` slot to the same object reference so
// downstream stages receive compile-time string payloads without retaining a
// stale lazy copy.
export const createUnspillOpenAIResponsesPayloadStage = (name: string) =>
  defineStep({
    name,
    services: service<UpstreamServices>(),
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
        'payload.unspilled': required<CanonicalOpenAIResponsesPayload>(),
      },
    },
    execute: async (req, scope) => {
      const unspilled = await unspillAllLazyText(req.payload, scope.services.fileStore);
      return await scope.next({
        ...req,
        payload: unspilled,
        'payload.unspilled': unspilled,
      });
    },
  });

// Conditionally unspills `req.payload` in place when `when(req)` returns true,
// leaving non-matching actions free of `FileStore` reads.
export const createUnspillOpenAIResponsesPayloadWhenStage = (options: {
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
      const payload = await unspillAllLazyText(req.payload, scope.services.fileStore);
      return await scope.next(payload === req.payload ? req : { ...req, payload });
    },
  });
