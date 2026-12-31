import {
  analyzeOptionalAffinity,
  projectOpaqueBlobForTarget,
  toOpaqueBlobAffinity,
  type AffinityCodec,
  type AffinityUnwrapResult,
  type OptionalAffinity,
} from './affinity.ts';
import {
  hasOpaqueBlobAffinity,
  readOpaqueBlobAffinitySlots,
  stripOpaqueBlobAffinity,
  withOpaqueBlobAffinity,
} from './opaque-blob-affinity.ts';
import type { OpaqueBlobCompatibilityIdentity } from '@floway-dev/upstream-shared';

interface PartCarrier {
  readonly slot: string;
  readonly domain: string;
  readonly value: string | undefined;
}

export const createPartAffinity = <Payload, Turn, Part extends object>(spec: {
  turns: (payload: Payload) => Turn[];
  withTurns: (payload: Payload, turns: Turn[]) => Payload;
  parts: (turn: Turn) => Part[] | undefined;
  withParts: (turn: Turn, parts: Part[]) => Turn;
  carrier: (part: Part) => PartCarrier | undefined;
  reasoning: (part: Part) => boolean;
  remove: (part: Part) => Part | undefined;
}) => ({
  unwrap: async (payload: Payload, codec: AffinityCodec): Promise<AffinityUnwrapResult<Payload>> => {
    const turns = spec.turns(payload);
    const entries: OptionalAffinity[] = [];
    let annotated: Turn[] | undefined;
    for (const [index, turn] of turns.entries()) {
      const parts = spec.parts(turn);
      if (!parts) continue;
      let next: Part[] | undefined;
      const unmarked = parts.some(part => spec.reasoning(part) && spec.carrier(part)?.value === undefined);
      for (const [i, part] of parts.entries()) {
        const carrier = spec.carrier(part);
        if (carrier?.value === undefined) continue;
        const blob = await codec.unwrap(carrier.value, carrier.domain);
        if (blob.kind === 'foreign') continue;
        // Unmarked reasoning inherits the turn's affinity. A foreign signature
        // still marks its own part and never inherits from another carrier.
        entries.push({ blob, carriesReasoning: unmarked || spec.reasoning(part) });
        next ??= parts.slice();
        next[i] = withOpaqueBlobAffinity(part, { [carrier.slot]: toOpaqueBlobAffinity(blob) });
      }
      if (!next) continue;
      annotated ??= turns.slice();
      annotated[index] = spec.withParts(turn, next);
    }
    return {
      payload: annotated ? spec.withTurns(payload, annotated) : payload,
      analysis: analyzeOptionalAffinity(entries),
    };
  },

  project: (payload: Payload, target: OpaqueBlobCompatibilityIdentity): Payload => {
    const turns = spec.turns(payload);
    let result: Turn[] | undefined;
    for (const [index, turn] of turns.entries()) {
      const parts = spec.parts(turn);
      if (!parts?.some(hasOpaqueBlobAffinity)) {
        result?.push(turn);
        continue;
      }
      result ??= turns.slice(0, index);
      const actions = parts.map(part => {
        const carrier = spec.carrier(part);
        if (!carrier) return;
        const affinity = readOpaqueBlobAffinitySlots(part)?.[carrier.slot];
        if (affinity) return { slot: carrier.slot, ...projectOpaqueBlobForTarget(affinity, target) };
        if (carrier.value !== undefined) return { kind: 'foreign' as const };
      });
      const incompatible = actions.some(action => action?.kind === 'remove' && action.incompatible);
      const next: Part[] = [];
      for (const [i, part] of parts.entries()) {
        const action = actions[i];
        if (incompatible && spec.reasoning(part) && (!action || (action.kind === 'remove' && action.incompatible))) continue;
        const clean = stripOpaqueBlobAffinity(part);
        if (action?.kind === 'remove') {
          const remaining = spec.remove(clean);
          if (remaining) next.push(remaining);
        } else {
          next.push(action?.kind === 'preserve' ? { ...clean, [action.slot]: action.value } : clean);
        }
      }
      if (next.length) result.push(spec.withParts(turn, next));
    }
    return result ? spec.withTurns(payload, result) : payload;
  },
});
