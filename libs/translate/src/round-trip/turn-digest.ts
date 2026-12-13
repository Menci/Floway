import { hashRoundTripContent } from './hash.ts';
import { isSupportedSidecarVersion, ROUND_TRIP_SIDECAR_VERSION, type RoundTripSidecarVersion } from './sidecar.ts';
import type { IRJSONObject, IRJSONValue } from '../ir/common/json.ts';
import { containsLazyText } from '@floway-dev/protocols/common';

export type RoundTripTurnDigest = Uint8Array;

export const replayMaterialsByType = <Material extends IRJSONObject & { readonly type: string }>(
  materials: readonly Material[],
  bucketOf: (material: Material) => string = material => material.type,
): [string, Material[]][] => {
  const groups = new Map<string, Material[]>();
  for (const material of materials) {
    const bucket = bucketOf(material);
    const group = groups.get(bucket) ?? [];
    group.push(material);
    groups.set(bucket, group);
  }
  return [...groups].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
};

const stringifyReplayMaterial = (material: IRJSONValue): string => {
  if (containsLazyText(material)) {
    throw new TypeError('Replay material contains unmaterialized LazyText; materialize before computing turn digest');
  }
  const text = JSON.stringify(material);
  if (text === undefined) throw new TypeError('Replay material is not JSON-serializable');
  return text;
};

export const computeRoundTripTurnDigest = async (material: IRJSONValue): Promise<RoundTripTurnDigest> =>
  await hashRoundTripContent(stringifyReplayMaterial(material));

export const verifyRoundTripTurnDigest = async (material: IRJSONValue, sourceTurnDigest: RoundTripTurnDigest): Promise<boolean> => {
  const digest = await hashRoundTripContent(stringifyReplayMaterial(material));
  return digest.length === sourceTurnDigest.length && digest.every((byte, index) => byte === sourceTurnDigest[index]);
};

export type TurnDigestMaterialProjector<Turn> = (turn: Turn, version: RoundTripSidecarVersion) => IRJSONValue;

/** Protocols provide native digest material; the shared digest format owns version selection. */
export const createTurnDigestComputer = <Turn>(
  materialOf: TurnDigestMaterialProjector<Turn>,
): (turn: Turn) => Promise<RoundTripTurnDigest> => async turn => {
  if (containsLazyText(turn)) {
    throw new TypeError('Turn contains unmaterialized LazyText; materialize before computing turn digest');
  }
  return await computeRoundTripTurnDigest(materialOf(turn, ROUND_TRIP_SIDECAR_VERSION));
};

export const createTurnDigestVerifier = <Turn>(
  materialOf: TurnDigestMaterialProjector<Turn>,
): (turn: Turn, sourceTurnDigest: RoundTripTurnDigest, version: number) => Promise<boolean> => async (turn, sourceTurnDigest, version) => {
  if (containsLazyText(turn)) {
    throw new TypeError('Turn contains unmaterialized LazyText; materialize before verifying turn digest');
  }
  return isSupportedSidecarVersion(version)
    ? await verifyRoundTripTurnDigest(materialOf(turn, version), sourceTurnDigest)
    : false;
};
