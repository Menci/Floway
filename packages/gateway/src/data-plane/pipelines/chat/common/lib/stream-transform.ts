import type { ManagedStream, ProducerScope, Result } from '@floway-dev/pipeline';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { ProtocolStreamError } from '@floway-dev/upstream';

type Stream<Event> = ManagedStream<Event, ProtocolStreamError>;
type Items<Event> = AsyncGenerator<Result<Event, ProtocolStreamError>, void, unknown>;

export const mapProtocolEvents = async function* <Input, Output>(
  source: Stream<Input>,
  producer: Pick<ProducerScope<object>, 'read'>,
  map: (event: Input) => Output | undefined,
  mapError?: (error: ProtocolStreamError) => ProtocolStreamError | Promise<ProtocolStreamError>,
): Items<Output> {
  for await (const item of producer.read(source)) {
    if (!item.ok) {
      yield mapError === undefined ? item : { ok: false, error: await mapError(item.error) };
      return;
    }
    const value = map(item.value);
    if (value !== undefined) yield { ok: true, value };
  }
};

export const flatMapProtocolEvents = async function* <Input, Output>(
  source: Stream<Input>,
  producer: Pick<ProducerScope<object>, 'read'>,
  map: (event: Input) => readonly Output[],
  mapError?: (error: ProtocolStreamError) => ProtocolStreamError | Promise<ProtocolStreamError>,
): Items<Output> {
  for await (const item of producer.read(source)) {
    if (!item.ok) {
      yield mapError === undefined ? item : { ok: false, error: await mapError(item.error) };
      return;
    }
    for (const value of map(item.value)) {
      yield { ok: true, value };
    }
  }
};

export const transformProtocolFrames = async function* <Input, Output>(
  source: Stream<Input>,
  producer: Pick<ProducerScope<object>, 'read'>,
  transform: (frames: AsyncIterable<ProtocolFrame<Input>>) => AsyncIterable<ProtocolFrame<Output>>,
): Items<Output> {
  const cursor = producer.read(source);
  let sourceState: 'open' | 'done' | 'err' = 'open';
  let failure: ProtocolStreamError | undefined;

  const frames: AsyncIterable<ProtocolFrame<Input>> = {
    [Symbol.asyncIterator]: () => ({
      async next() {
        if (sourceState !== 'open') return { done: true, value: undefined };
        const item = await cursor.next();
        if (item.done) {
          sourceState = 'done';
          return { done: false, value: doneFrame() };
        }
        if (item.value.ok) return { done: false, value: eventFrame(item.value.value) };
        sourceState = 'err';
        failure = item.value.error;
        return { done: true, value: undefined };
      },
    }),
  };

  for await (const frame of transform(frames)) {
    if (frame.type === 'event') yield { ok: true, value: frame.event };
  }

  if (failure !== undefined) {
    yield { ok: false, error: failure };
    return;
  }

  if (sourceState === 'open') {
    cursor.discard();
  }
};
