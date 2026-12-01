import {
  openaiResponsesItemId,
  type OpenAIResponsesStatefulStore,
} from '../../../../common/lib/responses-store.ts';
import type { LocalChatAnswer } from '../../../common/lib/local-answer.ts';
import { openAIResponsesLocalError } from '../errors.ts';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';

export class OpenAIResponsesItemNotFoundError extends Error {
  constructor(readonly itemId: string) {
    super(`Item with id '${itemId}' not found.`);
    this.name = 'OpenAIResponsesItemNotFoundError';
  }
}

const isStoredInputItem = (value: unknown): value is CanonicalOpenAIResponsesInputItem =>
  isJsonObject(value) && typeof value.type === 'string';

const hydrateItem = (
  item: CanonicalOpenAIResponsesInputItem,
  store: OpenAIResponsesStatefulStore,
): CanonicalOpenAIResponsesInputItem => {
  const id = openaiResponsesItemId(item);
  if (id === null) return item;
  const stored = store.getItemById(id);
  if (stored === undefined) {
    if (item.type === 'item_reference') throw new OpenAIResponsesItemNotFoundError(id);
    return item;
  }
  if (!isStoredInputItem(stored.payload.item)) {
    throw new TypeError(`Stored OpenAI Responses item '${id}' is malformed`);
  }
  return stored.payload.item;
};

export const hydrateOpenAIResponsesPayload = <
  Payload extends { readonly input: CanonicalOpenAIResponsesInputItem[] },
>(
  payload: Payload,
  store: OpenAIResponsesStatefulStore,
): Payload => ({
  ...payload,
  input: payload.input.map(item => hydrateItem(item, store)),
});

export type HydrateOpenAIResponsesInputResult<Payload> =
  | { readonly ok: true; readonly payload: Payload }
  | { readonly ok: false; readonly failure: LocalChatAnswer };

export const hydrateOpenAIResponsesInput = async <
  Payload extends Pick<CanonicalOpenAIResponsesPayload, 'model' | 'input' | 'previous_response_id'>,
>(
  payload: Payload,
  store: OpenAIResponsesStatefulStore,
): Promise<HydrateOpenAIResponsesInputResult<Payload>> => {
  const { previous_response_id: previousId, ...history } = payload;
  let input = payload.input;
  if (previousId != null) {
    const snapshot = await store.loadSnapshot(previousId);
    if (snapshot === null) {
      // https://github.com/openai/openai-agents-python/issues/2020
      return {
        ok: false,
        failure: openAIResponsesLocalError(400, `Previous response with id '${previousId}' not found.`, {
          param: 'previous_response_id',
          code: 'previous_response_not_found',
        }),
      };
    }
    input = [...snapshot.itemIds.map(id => ({ type: 'item_reference' as const, id })), ...input];
  }
  await store.loadInputItems(input, payload.input);
  try {
    input = hydrateOpenAIResponsesPayload({ ...history, input }, store).input;
  } catch (error) {
    if (!(error instanceof OpenAIResponsesItemNotFoundError)) throw error;
    return {
      ok: false,
      failure: openAIResponsesLocalError(404, error.message),
    };
  }

  await store.stageInputItems(payload.input);
  const hydrated: Payload = { ...payload, input };
  if (previousId != null) delete hydrated.previous_response_id;
  return { ok: true, payload: hydrated };
};
