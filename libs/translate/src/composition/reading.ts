import type { IRInputRequestHeader, IRInputTurn } from '../ir/input/types.ts';

export interface RestoredAssistantTurn<Turn> {
  readonly kind: 'restored';
  readonly turn: Turn;
  readonly sourceCallIds: readonly (string | undefined)[];
}

/** Native turns authenticate sidecars and bypass lazy IR conversion. */
export type SourceTurnSlot<AssistantTurn> =
  | { readonly kind: 'client'; readonly toIRInputTurns: () => IRInputTurn[] }
  | {
    readonly kind: 'assistant';
    readonly assistantTurn: AssistantTurn;
    readonly toIRInputTurns: () => IRInputTurn[];
    readonly callIds: () => readonly (string | undefined)[];
  };

/**
 * A request read into what a writer consumes.
 *
 * When a protocol has a top-level instruction field, it opens `turns` as a
 * leading client slot so `resolveReading` folds it into the opening client
 * turn and writers place it by item position alongside any following client
 * items.
 */
export interface SourceReading<AssistantTurn> {
  readonly request: IRInputRequestHeader;
  readonly turns: readonly SourceTurnSlot<AssistantTurn>[];
}

export const resolveReading = async <AssistantTurn, Resolved>(
  reading: SourceReading<AssistantTurn>,
  resolve: (turn: Extract<SourceTurnSlot<AssistantTurn>, { kind: 'assistant' }>) => Promise<Resolved | undefined>,
): Promise<(IRInputTurn | RestoredAssistantTurn<Resolved>)[]> => {
  const turns: (IRInputTurn | RestoredAssistantTurn<Resolved>)[] = [];
  const append = (input: readonly IRInputTurn[]): void => {
    for (const turn of input) {
      const previous = turns.at(-1);
      // Adjacent client turns collapse into one ordered run so target writers
      // see every item between assistant boundaries together.
      if (previous?.kind === 'client' && turn.kind === 'client') {
        turns[turns.length - 1] = { kind: 'client', items: [...previous.items, ...turn.items] };
      } else {
        turns.push(turn);
      }
    }
  };
  for (const turn of reading.turns) {
    if (turn.kind === 'client') {
      append(turn.toIRInputTurns());
      continue;
    }
    const result = await resolve(turn);
    if (result === undefined) {
      append(turn.toIRInputTurns());
      continue;
    }
    turns.push({ kind: 'restored', turn: result, sourceCallIds: turn.callIds() });
  }
  return turns;
};

/**
 * Groups conversation items into contiguous client and assistant runs.
 * When `mergeAdjacentAssistant` is false (Chat Completions), each assistant item
 * forms its own single-item assistant turn while consecutive client items still coalesce.
 */
export const partitionConversationTurns = <Item, Assistant extends Item = Item>(
  items: readonly Item[],
  isAssistant: ((item: Item) => item is Assistant) | ((item: Item) => boolean),
  mergeAdjacentAssistant = true,
): Array<{ role: 'assistant'; items: Assistant[] } | { role: 'client'; items: Exclude<Item, Assistant>[] }> => {
  const turns: Array<{ role: 'assistant' | 'client'; items: Item[] }> = [];
  for (const item of items) {
    if (isAssistant(item)) {
      const previous = turns.at(-1);
      if (mergeAdjacentAssistant && previous?.role === 'assistant') previous.items.push(item);
      else turns.push({ role: 'assistant', items: [item] });
      continue;
    }
    const previous = turns.at(-1);
    if (previous?.role === 'client') previous.items.push(item);
    else turns.push({ role: 'client', items: [item] });
  }
  return turns as Array<{ role: 'assistant'; items: Assistant[] } | { role: 'client'; items: Exclude<Item, Assistant>[] }>;
};
