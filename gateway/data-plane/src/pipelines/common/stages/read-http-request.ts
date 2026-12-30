import { gatewayHttpError } from '../lib/errors.ts';
import {
  decodeInboundHttpBody,
  parseDeclaredContentLength,
  type InboundHttpBodyDecodeResult,
} from '../lib/inbound-decode.ts';
import type {
  GatewayServices,
  InboundHttpRawBody,
  InboundHttpRequestBody,
  InboundHttpResponseValue,
} from '../space.ts';
import type { JsonSpillSchema } from '@floway-dev/json-shared';
import {
  defineStep,
  getHeader,
  optional,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { FileStore } from '@floway-dev/platform';

const payloadTooLargeMessage = (maxBodyBytes: number): string =>
  `Request body exceeds the maximum allowed size of ${maxBodyBytes} bytes.`;

const withPackFileStore = (svc: GatewayServices, fileStore: FileStore): GatewayServices => ({
  ...svc,
  fileStore,
  subRequestServices: () => withPackFileStore(svc.subRequestServices(), fileStore),
});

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
        'inbound.http.maxBodyBytes': optional<number>(),
      },
      consumes: ['inbound.http.raw', 'inbound.http.maxBodyBytes'],
      provides: {
        'inbound.http.body': required<InboundHttpRequestBody>(),
      },
    },
    shortCircuit: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
    execute: async (req, scope) => {
      const {
        'inbound.http.raw': raw,
        'inbound.http.maxBodyBytes': maxBodyBytes,
        ...rest
      } = req;

      if (maxBodyBytes !== undefined && (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0)) {
        throw new RangeError(`inbound.http.maxBodyBytes must be a non-negative safe integer (got ${maxBodyBytes})`);
      }

      if (maxBodyBytes !== undefined) {
        const declaredLength = parseDeclaredContentLength(
          getHeader(rest['inbound.http.headers'], 'content-length'),
        );
        if (declaredLength !== null && declaredLength > maxBodyBytes) {
          if (raw !== null) scope.discard(raw);
          scope.services.dump?.error('gateway');
          return { 'inbound.http.response': gatewayHttpError(413, payloadTooLargeMessage(maxBodyBytes)) };
        }
      }

      if (raw === null) {
        return await scope.next({
          ...rest,
          'inbound.http.body': { kind: 'none' },
        });
      }

      const reader = scope.open(raw);
      let decoded: InboundHttpBodyDecodeResult;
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
          ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
        });
      } finally {
        reader.discard();
      }

      if (!decoded.ok) {
        scope.services.dump?.error('gateway');
        return { 'inbound.http.response': gatewayHttpError(413, payloadTooLargeMessage(decoded.maxBodyBytes)) };
      }

      const { body, offload } = decoded;
      if (offload === null) {
        return await scope.next({
          ...rest,
          'inbound.http.body': body,
        });
      }

      scope.services.onAfterDrain(() => offload.discard());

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
