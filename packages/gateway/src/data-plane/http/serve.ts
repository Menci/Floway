import type { DataPlaneHttpRoute } from './routes.ts';
import { openDumpAccumulator, type DumpAccumulator } from '../../dump/accumulator.ts';
import { readRequestBody } from '../../dump/request-body.ts';
import { recordSelectedDumpMetadata } from '../../dump/selected-usage.ts';
import { apiKeyFromContext, userFromContext, type AuthedContext } from '../../middleware/auth.ts';
import { backgroundSchedulerFromContext } from '../../runtime/background.ts';
import { getRuntimeLocation } from '../../runtime/runtime-info.ts';
import type { HttpResponseExit, UsageObservation } from '../pipelines/common/facts.ts';
import { allowsBody } from '../pipelines/common/lib/errors.ts';
import { getGatewayEntries } from '../pipelines/common/lib/plugins.ts';
import { createGatewayServices } from '../pipelines/common/services.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { createHostScope, type Entry } from '@floway-dev/pipeline';
import type { BackgroundScheduler } from '@floway-dev/platform';

export interface ExecutePipelineHttpOptions<I, O extends HttpResponseExit, S extends object> {
  readonly entry: Entry<I, O, S>;
  readonly facts: NoInfer<I>;
  readonly services: NoInfer<S>;
  readonly signal: AbortSignal;
  readonly waitUntil: BackgroundScheduler;
  readonly dump: DumpAccumulator | null;
  readonly panicResponse: (error: unknown) => Response;
}

const toResponseHeaders = (headers: HttpHeaders): Array<[string, string]> =>
  headers.map(([name, value]): [string, string] => {
    if (typeof value !== 'string') {
      throw new TypeError(`HTTP response header ${name} contains a Secret`);
    }
    return [name, value];
  });

const toBodyBytes = (body: Uint8Array): Uint8Array<ArrayBuffer> =>
  body.buffer instanceof ArrayBuffer
    ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    : new Uint8Array(body);

export const executePipelineHttp = async <I, O extends HttpResponseExit, S extends object>(
  options: ExecutePipelineHttpOptions<I, O, S>,
): Promise<Response> => {
  const { entry, facts, services, signal, waitUntil, dump, panicResponse } = options;
  const controller = new AbortController();
  const onExternalAbort = (): void => {
    controller.abort(signal.reason);
  };
  if (signal.aborted) {
    controller.abort(signal.reason);
  } else {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const host = createHostScope({ signal: controller.signal, waitUntil });
  const call = host.run(entry, facts, { services });

  let answer: O;
  try {
    answer = await call;
  } catch (error) {
    signal.removeEventListener('abort', onExternalAbort);
    host.close();
    console.error('[pipeline-response]', error);
    if (controller.signal.aborted) {
      dump?.failed(controller.signal.reason);
      dump?.finalize(499, []);
      return new Response(null, { status: 499 });
    }
    dump?.failed(error);
    const response = panicResponse(error);
    return dump === null ? response : dump.finalize(response);
  }

  let metadata: Promise<void> | undefined;
  let handedOffToStream = false;
  let cleanupStream: ((reason: unknown) => void) | undefined;
  try {
    let usagePromise: Promise<UsageObservation> | undefined;
    if (answer.usage !== undefined) {
      usagePromise = host.read(answer.usage);
      waitUntil(usagePromise.then(() => undefined));
    }
    if (dump !== null && answer.candidate !== undefined) {
      metadata = recordSelectedDumpMetadata(dump, answer.candidate, usagePromise);
    }

    if (answer.http === null) {
      signal.removeEventListener('abort', onExternalAbort);
      host.abort(call, controller.signal.aborted ? controller.signal.reason : undefined).discard();
      host.close();
      if (controller.signal.aborted) dump?.markFailedIfUnset(controller.signal.reason);
      dump?.finalize(499, [], metadata);
      return new Response(null, { status: 499 });
    }

    const { status, statusText, headers, body } = answer.http;
    const headersInit = toResponseHeaders(headers);
    const init: ResponseInit = { status, statusText, headers: headersInit };

    if (!allowsBody(status) || body === null || body instanceof Uint8Array) {
      const responseBody = !allowsBody(status) || body === null || !(body instanceof Uint8Array)
        ? null
        : toBodyBytes(body);
      const raw = new Response(responseBody, init);
      signal.removeEventListener('abort', onExternalAbort);
      host.abort(call, controller.signal.aborted ? controller.signal.reason : undefined).discard();
      host.close();
      handedOffToStream = true;
      return dump === null ? raw : dump.finalize(raw, metadata);
    }

    const cursor = host.read(body);
    let finished = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

    const finish = (abort: boolean, reason?: unknown): void => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', onExternalAbort);
      controller.signal.removeEventListener('abort', onAbort);
      if (abort) {
        controller.abort(reason);
        cursor.discard();
        host.abort(call, reason).discard();
      } else {
        host.abort(call).discard();
      }
      host.close();
    };
    cleanupStream = reason => finish(true, reason);

    const onAbort = (): void => {
      if (finished) return;
      const reason = controller.signal.reason ?? new DOMException('Aborted', 'AbortError');
      dump?.markFailedIfUnset(reason);
      finish(true, reason);
      try {
        streamController?.error(reason);
      } catch {
        // Controller may already be closed or errored.
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        streamController = ctrl;
        if (controller.signal.aborted) {
          onAbort();
        } else {
          controller.signal.addEventListener('abort', onAbort, { once: true });
        }
      },
      async pull(ctrl) {
        if (finished) return;
        try {
          const item = await cursor.next();
          if (finished) return;
          if (item.done) {
            finish(false);
            ctrl.close();
            return;
          }
          if (item.value.ok) {
            ctrl.enqueue(item.value.value);
            return;
          }
          if (controller.signal.aborted) {
            const reason = controller.signal.reason ?? new DOMException('Aborted', 'AbortError');
            dump?.markFailedIfUnset(reason);
            finish(true, reason);
            ctrl.close();
            return;
          }
          const streamError = item.value.error.cause ?? item.value.error;
          dump?.markFailedIfUnset(streamError);
          finish(true, streamError);
          ctrl.error(streamError);
        } catch (error) {
          console.error('[pipeline-response]', error);
          if (finished) return;
          dump?.markFailedIfUnset(error);
          finish(true, error);
          ctrl.error(error);
        }
      },
      cancel(reason) {
        if (finished) return;
        dump?.markFailedIfUnset(reason ?? 'Client canceled response');
        finish(true, reason);
      },
    }, { highWaterMark: 0 });

    const raw = new Response(stream, init);
    const response = dump === null ? raw : dump.finalize(raw, metadata);
    handedOffToStream = true;
    return response;
  } catch (error) {
    if (handedOffToStream) throw error;
    const aborted = controller.signal.aborted;
    const abortReason = aborted ? controller.signal.reason : undefined;
    if (cleanupStream !== undefined) {
      cleanupStream(aborted ? abortReason : error);
    } else {
      signal.removeEventListener('abort', onExternalAbort);
      host.abort(call, aborted ? abortReason : error).discard();
      host.close();
    }
    console.error('[pipeline-response]', error);
    if (aborted) {
      dump?.failed(abortReason);
      dump?.finalize(499, [], metadata);
      return new Response(null, { status: 499 });
    }
    dump?.failed(error);
    const response = panicResponse(error);
    return dump === null ? response : dump.finalize(response, metadata);
  }
};

export const servePipelineHttp = async (
  c: AuthedContext,
  route: DataPlaneHttpRoute,
): Promise<Response> => {
  const startedAt = Date.now();
  const request = c.req.raw;
  const apiKey = apiKeyFromContext(c);
  const subject = userFromContext(c);
  const waitUntil = backgroundSchedulerFromContext(c);
  const requestBody = await readRequestBody(c);
  const dump = openDumpAccumulator(c, request.method, apiKey, requestBody, waitUntil, true);
  const services = createGatewayServices({
    apiKey,
    subject,
    runtimeLocation: getRuntimeLocation(request),
    dump: dump ?? undefined,
  });

  return await executePipelineHttp({
    entry: getGatewayEntries().httpEntry,
    facts: {
      'http.url': request.url,
      'http.method': request.method,
      'http.headers': [...request.headers],
      'http.body': request.body === null ? null : requestBody.bytes,
      'serve.startedAt': startedAt,
    },
    services,
    signal: request.signal,
    waitUntil,
    dump,
    panicResponse: route.panicResponse,
  });
};
