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

export function partitionByRole<Item, Assistant extends Item>(
  items: readonly Item[],
  isAssistant: (item: Item) => item is Assistant,
): Array<{ role: 'assistant'; items: Assistant[] } | { role: 'client'; items: Exclude<Item, Assistant>[] }>;
export function partitionByRole<Item>(
  items: readonly Item[],
  isAssistant: (item: Item) => boolean,
): Array<{ role: 'assistant' | 'client'; items: Item[] }>;
export function partitionByRole<Item>(
  items: readonly Item[],
  isAssistant: (item: Item) => boolean,
): Array<{ role: 'assistant' | 'client'; items: Item[] }> {
  const turns: Array<{ role: 'assistant' | 'client'; items: Item[] }> = [];
  for (const item of items) {
    const role = isAssistant(item) ? 'assistant' : 'client';
    const previous = turns.at(-1);
    if (previous?.role === role) previous.items.push(item);
    else turns.push({ role, items: [item] });
  }
  return turns;
}
