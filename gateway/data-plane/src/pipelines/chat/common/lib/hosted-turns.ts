import { abortedFailure } from '../../../common/lib/errors.ts';
import type { Result, Scope, Stream, StreamReader } from '@floway-dev/pipeline';
import type { OperationError, OperationOk, OperationStreamError } from '@floway-dev/upstream';

// A hosted-tool loop reads one model turn at a time. Only follow-ups own a
// child call here. Abort that call before discarding its reader so leaf I/O
// sees cancellation before teardown drains the stream.
export const hostedTurns = <Event>(
  producer: Scope,
  first: Stream<Event, OperationStreamError>,
) => {
  let reader: StreamReader<Event, OperationStreamError> | undefined = producer.open(first);
  let current: Promise<unknown> | undefined;

  const release = () => {
    if (current) producer.cancel(current);
    current = undefined;
    reader?.discard();
    reader = undefined;
  };

  return {
    get reader() {
      if (!reader) throw new Error('No active hosted tool turn');
      return reader;
    },
    release,
    async next<ErrorBody>(call: Promise<{
      response: Result<OperationOk<Stream<Event, OperationStreamError>>, OperationError<ErrorBody>>;
    }>): Promise<OperationError<ErrorBody> | undefined> {
      current = call;
      const { response } = await call;
      if (producer.signal.aborted) {
        release();
        return abortedFailure(producer.signal.reason);
      }
      if (!response.ok) {
        release();
        return response.error;
      }
      reader = producer.open(response.value.body);
    },
  };
};
