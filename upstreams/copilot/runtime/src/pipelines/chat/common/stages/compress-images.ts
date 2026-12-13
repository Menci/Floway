import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { LazyTextBlobStore } from '@floway-dev/protocols/common';
import type {
  UpstreamModel,
  UpstreamServices,
} from '@floway-dev/upstream';

declare module '@floway-dev/upstream' {
  interface UpstreamServices {
    readonly imageProcessor: ImageProcessor;
  }
}

export const createCopilotCompressImagesStage = <Payload>(options: {
  readonly name: string;
  readonly compress: (
    payload: Payload,
    upstreamModelId: string,
    imageProcessor: ImageProcessor,
    fileStore?: LazyTextBlobStore,
  ) => Promise<Payload>;
}) =>
  defineStep({
    name: options.name,
    services: service<UpstreamServices>(),
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<Payload>(),
      },
      provides: {
        payload: required<Payload>(),
      },
    },
    execute: async (req, scope) => await scope.next({
      ...req,
      payload: await options.compress(
        req.payload,
        req.model.upstreamModelId,
        scope.services.imageProcessor,
        scope.services.fileStore,
      ),
    }),
  });
