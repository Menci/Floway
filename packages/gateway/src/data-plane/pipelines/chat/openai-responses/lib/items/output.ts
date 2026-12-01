import type { StoredOpenAIResponsesItem } from '../../../../../../repo/types.ts';
import {
  hashOpenAIResponsesItem,
  openaiResponsesItemId,
  type OpenAIResponsesStatefulStore,
} from '../../../../common/lib/responses-store.ts';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  openaiResponsesResultToEvents,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStoredItem,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

const requireMessageId = (item: OpenAIResponsesStoredItem): void => {
  if (item.type === 'message' && (typeof item.id !== 'string' || item.id.length === 0)) {
    throw new TypeError('OpenAI Responses message output has no id');
  }
};

const finalizedRow = async (
  item: OpenAIResponsesStoredItem,
  apiKeyId: string,
): Promise<StoredOpenAIResponsesItem> => {
  const id = openaiResponsesItemId(item);
  if (id === null) throw new TypeError(`OpenAI Responses ${item.type} output has no id`);
  return {
    id,
    apiKeyId,
    payload: { item },
    itemHash: await hashOpenAIResponsesItem(item),
    refreshedAt: Date.now(),
  };
};

// Complete output items become reusable at their first done frame, so each row
// commits before that frame is yielded. Later done frames remain visible but
// cannot replace the durable item. The response snapshot commits separately
// before a successful terminal frame. Failed responses keep completed item rows
// but never a snapshot.
export const wrapOpenAIResponsesClientOutput = async function* (
  frames: AsyncIterable<ProtocolFrame<OpenAIResponsesStreamEventEx>>,
  args: {
    readonly store: OpenAIResponsesStatefulStore;
    readonly responseId: string;
  },
): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
  const { store, responseId } = args;
  const finalizedOutputIds = new Map<number, string>();
  let sawCompactionItem = false;

  const persistFinalizedItem = async (item: OpenAIResponsesOutputItemEx, outputIndex: number): Promise<void> => {
    if (finalizedOutputIds.has(outputIndex)) return;
    const row = await finalizedRow(item, store.apiKeyId);
    await store.persistOutputItem(row);
    finalizedOutputIds.set(outputIndex, row.id);
  };

  const clientEnvelope = (response: OpenAIResponsesResultEx): OpenAIResponsesResultEx => ({
    ...response,
    id: responseId,
  });

  for await (const frame of frames) {
    if (frame.type !== 'event') {
      yield frame;
      continue;
    }
    const event = frame.event;

    if (event.type === 'response.queued' || event.type === 'response.created' || event.type === 'response.in_progress') {
      yield eventFrame({ ...event, response: clientEnvelope(event.response) });
      continue;
    }

    if (event.type === 'response.output_item.added') {
      requireMessageId(event.item);
      yield frame;
      continue;
    }

    if (event.type === 'response.output_item.done') {
      requireMessageId(event.item);
      if (store.writesState) {
        if (isOpenAIResponsesCompactionItem(event.item)) sawCompactionItem = true;
        await persistFinalizedItem(event.item, event.output_index);
      }
      yield frame;
      continue;
    }

    if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      event.response.output.forEach(requireMessageId);
      if (store.writesState) {
        const finalizedIds = new Set(finalizedOutputIds.values());
        event.response.output.forEach((item, outputIndex) => {
          const id = openaiResponsesItemId(item);
          if ((id === null || !finalizedIds.has(id)) && !finalizedOutputIds.has(outputIndex)) {
            throw new TypeError(`OpenAI Responses terminal output_index ${outputIndex} arrived before output_item.done`);
          }
        });
        const orderedOutputIds = [...finalizedOutputIds]
          .toSorted(([left], [right]) => left - right)
          .map(([, id]) => id);
        await store.commitSnapshot(responseId, sawCompactionItem ? 'replace' : 'append', orderedOutputIds);
      }
      yield eventFrame({ ...event, response: clientEnvelope(event.response) });
      return;
    }

    if (event.type === 'response.failed') {
      yield eventFrame({ ...event, response: clientEnvelope(event.response) });
      return;
    }
    yield frame;
  }
};

export const persistOpenAIResponsesCompactionResult = async (
  result: OpenAIResponsesCompactionResultEx,
  args: {
    readonly store: OpenAIResponsesStatefulStore;
    readonly responseId: string;
  },
): Promise<OpenAIResponsesCompactionResultEx> => {
  const { store, responseId } = args;
  const outputIds: string[] = [];
  let sawCompactionItem = false;

  for (const item of result.output) {
    requireMessageId(item);
    if (store.writesState) {
      if (isOpenAIResponsesCompactionItem(item)) sawCompactionItem = true;
      const row = await finalizedRow(item, store.apiKeyId);
      await store.persistOutputItem(row);
      outputIds.push(row.id);
    }
  }

  if (store.writesState) {
    await store.commitSnapshot(responseId, sawCompactionItem ? 'replace' : 'append', outputIds);
  }

  return { ...result, id: responseId };
};

export const syntheticEventsFromResult = async function* (
  result: OpenAIResponsesResultEx,
): AsyncIterable<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
  yield* openaiResponsesResultToEvents(result, { genericOutputItems: true });
  yield doneFrame();
};
