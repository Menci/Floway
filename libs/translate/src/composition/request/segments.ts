import type { RestoredAssistantTurn } from '../reading.ts';
import type { IRInputTurnWithCallIds } from './call-ids.ts';

// Visits IR runs split at sidecar-resolved assistant turns without allocating an
// intermediate segment list. `leading` is true only before the first restored or
// flushed IR boundary so top-level instruction hoisting never crosses a restored turn.
export const forEachConversationSegment = <Turn>(
  turns: readonly (IRInputTurnWithCallIds | RestoredAssistantTurn<Turn>)[],
  handlers: {
    readonly onRestored: (turn: Turn) => void;
    readonly onIR: (turns: readonly IRInputTurnWithCallIds[], leading: boolean) => void;
  },
): void => {
  let current: IRInputTurnWithCallIds[] = [];
  let leading = true;
  const flush = (): void => {
    if (current.length === 0) return;
    const batch = current;
    current = [];
    handlers.onIR(batch, leading);
    leading = false;
  };
  for (const piece of turns) {
    if (piece.kind === 'restored') {
      flush();
      leading = false;
      handlers.onRestored(piece.turn);
      continue;
    }
    current.push(piece);
  }
  flush();
};
