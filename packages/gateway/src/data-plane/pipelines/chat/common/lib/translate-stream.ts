import type { ManagedStream, ProducerScope } from '@floway-dev/pipeline';
import { doneFrame, eventFrame, isJsonObject, type JsonObject, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { ChatTargetApi, ProtocolStreamError } from '@floway-dev/upstream';

const isFailureEvent = (value: unknown): value is JsonObject =>
  isJsonObject(value) && (isJsonObject(value.error) || value.type === 'error' || value.type === 'response.failed');

const protocolFailureEvent = (operation: ChatTargetApi, event: JsonObject): JsonObject | undefined => {
  if (operation === 'openaiResponses') {
    const failed = isJsonObject(event.failed) ? event.failed : undefined;
    const resource = failed?.response;
    if (
      isJsonObject(resource)
      && isJsonObject(resource.error)
      && (resource.error.code === 'bio_policy' || resource.error.code === 'cyber_policy')
    ) return failed;
    if (isJsonObject(event.notification)) return event.notification;
    if (failed !== undefined) return failed;
  }
  return isFailureEvent(event) ? event : undefined;
};

const isResponsesPolicyFailure = (operation: ChatTargetApi, event: JsonObject): boolean => {
  if (operation !== 'openaiResponses' || event.type !== 'response.failed') return false;
  const { response } = event;
  return isJsonObject(response)
    && isJsonObject(response.error)
    && (response.error.code === 'bio_policy' || response.error.code === 'cyber_policy');
};

const translatedFailureEvent = (source: ChatTargetApi, event: JsonObject): JsonObject =>
  source === 'openaiResponses'
    ? event.type === 'response.failed' ? { failed: event } : { notification: event }
    : event;

export interface TranslateChatStreamOptions {
  readonly source: ChatTargetApi;
  readonly target: ChatTargetApi;
}

const UPSTREAM_ERROR_ABORT = Symbol('chat-translate-upstream-error');

export const translateChatStream = <In, Out>(
  stream: ManagedStream<In, ProtocolStreamError>,
  scope: Pick<ProducerScope<object>, 'wrapStream'>,
  options: TranslateChatStreamOptions,
  translate: (frames: AsyncIterable<ProtocolFrame<In>>) => AsyncIterable<ProtocolFrame<Out>>,
): ManagedStream<Out, ProtocolStreamError> => scope.wrapStream(stream, async function* (inner, producer) {
  const cursor = producer.read(inner);
  let sourceState: 'open' | 'done' | 'err' = 'open';
  let sourceError: ProtocolStreamError | undefined;
  let policyFailure = false;

  const input: AsyncIterableIterator<ProtocolFrame<In>> = {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      if (sourceState !== 'open') return { done: true, value: undefined };
      const item = await cursor.next();
      if (item.done) {
        sourceState = 'done';
        return { done: false, value: doneFrame() };
      }
      if (item.value.ok) {
        return { done: false, value: eventFrame(item.value.value) };
      }
      const { error } = item.value;
      sourceState = 'err';
      sourceError = error;
      if (error.kind !== 'protocol' || error.event === undefined) {
        throw UPSTREAM_ERROR_ABORT;
      }
      const event = protocolFailureEvent(options.target, error.event);
      if (event === undefined) {
        throw UPSTREAM_ERROR_ABORT;
      }
      policyFailure = isResponsesPolicyFailure(options.target, event);
      return { done: false, value: eventFrame(event as In) };
    },
  };

  let translatedError: JsonObject | undefined;
  let producedPolicyResult = false;
  try {
    for await (const frame of translate(input)) {
      if (frame.type === 'done') continue;
      if (sourceError === undefined || (policyFailure && !isFailureEvent(frame.event))) {
        if (policyFailure) producedPolicyResult = true;
        yield { ok: true, value: frame.event };
      } else if (isFailureEvent(frame.event)) {
        if (translatedError !== undefined) {
          throw new Error('Chat translation emitted multiple terminal errors');
        }
        translatedError = frame.event;
      }
    }
  } catch (error) {
    if (error !== UPSTREAM_ERROR_ABORT) throw error;
  }

  if (sourceError !== undefined && !producedPolicyResult) {
    const error: ProtocolStreamError = sourceError.kind === 'protocol'
      ? translatedError !== undefined
        ? { kind: 'protocol', cause: sourceError.cause, event: translatedFailureEvent(options.source, translatedError) }
        : { kind: 'protocol', cause: sourceError.cause }
      : sourceError;
    yield { ok: false, error };
    return;
  }

  if (sourceState === 'open') {
    cursor.discard();
  }
});
