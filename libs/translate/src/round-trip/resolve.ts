import type { SidecarCodec } from './codec.ts';
import type { InputAssistantTurnByProtocol, InputAssistantTurnFor } from './input-assistant-turn.ts';
import { restoreAssistantTurn } from './reference/restore.ts';
import type { ReplayContent } from './reference/types.ts';
import { decodeRoundTripSidecar, hasRoundTripTarget, type AnyRoundTripSidecar } from './sidecar.ts';
import type { RoundTripTurnDigest } from './turn-digest.ts';
import {
  unspillAllLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/protocols/common';

export interface SidecarOccurrence<Turn> {
  readonly data: string;
  readonly withoutSidecar: () => Turn;
}

export interface SidecarRecognition<RawTurn, UnspilledTurn = RawTurn> {
  readonly inspect: (turn: RawTurn) => SidecarOccurrence<RawTurn>[];
  readonly verify: (turn: UnspilledTurn, digest: RoundTripTurnDigest, version: number) => Promise<boolean>;
  readonly collectCandidates: (turn: RawTurn) => ReplayContent[];
}

export const roundTripAssistantTurn = async <
  Source extends keyof InputAssistantTurnByProtocol,
  Target extends keyof InputAssistantTurnByProtocol,
  RawSourceTurn,
  UnspilledSourceTurn = RawSourceTurn,
>(
  source: Source,
  target: Target,
  turn: RawSourceTurn,
  codec: SidecarCodec,
  recognition: SidecarRecognition<RawSourceTurn, UnspilledSourceTurn>,
  fileStore?: LazyTextBlobStore,
): Promise<InputAssistantTurnFor<Target, TextValue> | undefined> => {
  const { inspect, verify, collectCandidates } = recognition;
  let selected: { carrier: SidecarOccurrence<RawSourceTurn>; sidecar: AnyRoundTripSidecar } | undefined;
  for (const carrier of inspect(turn)) {
    const sidecar = await decodeRoundTripSidecar(codec, source, carrier.data);
    if (sidecar === undefined) continue;
    if (selected !== undefined) throw new Error('Assistant turn has multiple recognized round-trip sidecars');
    selected = { carrier, sidecar };
  }
  if (selected === undefined || !hasRoundTripTarget(selected.sidecar, target)) return undefined;
  const rawSourceTurn = selected.carrier.withoutSidecar();
  const blobCache = new Map<string, Promise<string>>();
  const sourceTurn = await unspillAllLazyText(rawSourceTurn, fileStore, blobCache) as unknown as UnspilledSourceTurn;
  if (!(await verify(sourceTurn, selected.sidecar.sourceTurnDigest, selected.sidecar.v))) return undefined;
  const resolved = await restoreAssistantTurn(
    target,
    collectCandidates(rawSourceTurn),
    selected.sidecar.targetTurn,
    selected.sidecar.referencedContentHashes,
    { fileStore, blobCache },
  );
  if (!resolved.ok) throw new Error(`Authenticated assistant-turn sidecar restoration failed: ${resolved.reason}`);
  return resolved.value;
};
