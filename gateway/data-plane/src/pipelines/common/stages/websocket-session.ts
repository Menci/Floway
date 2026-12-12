import { createAsyncMessageQueue } from '../lib/async-queue.ts';
import type {
  GatewayWebSocketServices,
  InboundWebSocketResponseValue,
  WebSocketMessage,
} from '../space.ts';
import {
  carryResources,
  createStream,
  defineTerminal,
  ok,
  required,
  service,
  type HttpHeaders,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

export const wsTextMessage = (text: string): WebSocketMessage => ({ kind: 'text', text });

export const wsBinaryMessage = (bytes: Uint8Array): WebSocketMessage => ({ kind: 'binary', bytes });

export const webSocketMessageBytes = (message: WebSocketMessage): Uint8Array =>
  message.kind === 'text' ? UTF8_ENCODER.encode(message.text) : message.bytes;

export const webSocketMessageText = (message: WebSocketMessage): string =>
  message.kind === 'text' ? message.text : UTF8_DECODER.decode(message.bytes);

export interface WebSocketSessionContext {
  readonly scope: StageScope<GatewayWebSocketServices>;
  readonly url: string;
  readonly headers: HttpHeaders;
  readonly emit: (message: WebSocketMessage) => boolean;
  readonly close: () => void;
}

// Generic full-duplex WebSocket state-machine stage factory: consumes the
// connection's inbound `inbound.ws.messages` stream and produces the single-key
// `inbound.ws.response` carrying 101 handshake headers and the outbound stream,
// keeping child `scope.run()` / `scope.cancel()` custody bounded to the
// connection's producer scope.
export const createWebSocketSessionStage = (
  options: {
    readonly name: string;
    readonly headers?: HttpHeaders;
    readonly createSession: (ctx: WebSocketSessionContext) => {
      // Invoked for every inbound frame as soon as it arrives so control frames
      // (e.g. interrupts) execute without waiting behind long-running turns.
      readonly onMessage: (message: WebSocketMessage) => void | Promise<void>;
      // Invoked once when the inbound stream ends or the connection aborts; awaited
      // before the outbound stream finishes so child sub-pipeline calls cancel
      // cleanly within the producer scope.
      readonly onClose?: () => void | Promise<void>;
    };
  },
) => defineTerminal({
  name: options.name,
  services: service<GatewayWebSocketServices>(),
  request: {
    'inbound.http.url': required<string>(),
    'inbound.http.headers': required<HttpHeaders>(),
    'inbound.ws.messages': required<Stream<WebSocketMessage>>(),
  },
  response: {
    'inbound.ws.response': required<InboundWebSocketResponseValue>(),
  },
  execute: async (req, scope) => {
    const inboundUrl = req['inbound.http.url'];
    const inboundHeaders = req['inbound.http.headers'];
    const inboundMessages = req['inbound.ws.messages'];
    const outboundStream = createStream(
      scope,
      producer => (async function* (): AsyncGenerator<Result<WebSocketMessage, never>> {
        const inboundReader = producer.open(inboundMessages);
        const outbound = createAsyncMessageQueue<WebSocketMessage>();
        let closePromise: Promise<void> | null = null;
        let hasPumpError = false;
        let inboundEnded = false;
        let outboundClosed = false;

        const handler = options.createSession({
          scope: producer,
          url: inboundUrl,
          headers: inboundHeaders,
          emit: message => !producer.signal.aborted && outbound.push(message),
          close: () => { outbound.close(); },
        });

        const runCloseOnce = (): Promise<void> => {
          closePromise ??= Promise.resolve().then(() => handler.onClose?.());
          return closePromise;
        };

        const onAbort = (): void => {
          outbound.abort();
        };
        producer.signal.addEventListener('abort', onAbort, { once: true });

        const inboundPump = (async () => {
          try {
            while (!outboundClosed && !producer.signal.aborted) {
              const step = await inboundReader.next();
              if (step.done || outboundClosed || producer.signal.aborted) break;
              await handler.onMessage(step.value.value);
            }
          } catch (error) {
            if (!outboundClosed) {
              hasPumpError = true;
              outbound.fail(error);
            }
          } finally {
            try {
              await runCloseOnce();
            } catch (closeError) {
              if (!hasPumpError && !outboundClosed) {
                hasPumpError = true;
                outbound.fail(closeError);
              }
            } finally {
              inboundEnded = true;
              outbound.close();
            }
          }
        })();
        void inboundPump;

        try {
          while (true) {
            const next = await outbound.shift();
            if (next.done || producer.signal.aborted) break;
            yield ok(next.value);
          }
        } finally {
          outboundClosed = true;
          producer.signal.removeEventListener('abort', onAbort);
          outbound.abort();
          inboundReader.discard();
          await runCloseOnce().catch(() => {});
          if (inboundEnded) {
            await inboundPump.catch(() => {});
          }
        }
      })(),
      { moveResources: [inboundMessages] },
    );

    const headers = options.headers ?? [];
    return {
      'inbound.ws.response': carryResources({ headers, messages: outboundStream }, outboundStream),
    };
  },
});
