import { decodeInboundHttpBody } from '../lib/inbound-decode.ts';
import type {
  GatewayServices,
  InboundHttpRawBody,
  InboundHttpRequestBody,
} from '../space.ts';
import type { JsonSpillSchema } from '@floway-dev/json-shared';
import {
  defineStep,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { FileStore } from '@floway-dev/platform';

const withPackFileStore = (svc: GatewayServices, fileStore: FileStore): GatewayServices => ({
  ...svc,
  fileStore,
  subRequestServices: () => withPackFileStore(svc.subRequestServices(), fileStore),
});

// Reads `inbound.http.raw` in a single pass alongside streaming dump capture,
// decoding JSON or multipart bodies into `inbound.http.body` and offloading
// large leaf fields into a request-scoped `PackFileStore` when enabled.
export const createReadHttpRequestStage = (spillSchema?: JsonSpillSchema) =>
  defineStep({
    name: 'gateway:read-http-request',
    services: {
      needs: service<GatewayServices>(),
      provides: service<Pick<GatewayServices, 'fileStore' | 'subRequestServices'>>(),
    },
    request: {
      needs: {
        'inbound.http.headers': required<HttpHeaders>(),
        'inbound.http.raw': required<InboundHttpRawBody>(),
      },
      consumes: ['inbound.http.raw'],
      provides: {
        'inbound.http.body': required<InboundHttpRequestBody>(),
      },
    },
    execute: async (req, scope) => {
      const { 'inbound.http.raw': raw, ...rest } = req;
      if (raw === null) {
        return await scope.next({
          ...rest,
          'inbound.http.body': { kind: 'none' },
        });
      }

      const reader = scope.open(raw);
      let decoded: Awaited<ReturnType<typeof decodeInboundHttpBody>>;
      try {
        decoded = await decodeInboundHttpBody({
          reader,
          headers: rest['inbound.http.headers'],
          dump: scope.services.dump,
          auth: scope.services.auth,
          repo: scope.services.gatewayRepo,
          fileStore: scope.services.fileStore,
          signal: scope.signal,
          ...(spillSchema !== undefined ? { spillSchema } : {}),
        });
      } finally {
        reader.discard();
      }

      const { body, offload } = decoded;
      if (offload === null) {
        return await scope.next({
          ...rest,
          'inbound.http.body': body,
        });
      }

      const onAfterDrain = scope.services.onAfterDrain;
      if (onAfterDrain === undefined) {
        await offload.discard();
        throw new Error('GatewayServices.onAfterDrain is required when inbound request offloading is active');
      }
      onAfterDrain(() => offload.discard());

      const packFileStore = offload.fileStore;
      const parentSubRequestServices = scope.services.subRequestServices;
      return await scope.next(
        {
          ...rest,
          'inbound.http.body': body,
        },
        {
          services: {
            fileStore: packFileStore,
            subRequestServices: () => withPackFileStore(parentSubRequestServices(), packFileStore),
          },
        },
      );
    },
  });

export const readHttpRequestStage = createReadHttpRequestStage();
