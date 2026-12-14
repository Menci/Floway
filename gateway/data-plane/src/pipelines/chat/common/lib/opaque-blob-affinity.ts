import type { OpaqueBlobCompatibilityIdentity } from '@floway-dev/upstream-shared';

// In-memory symbol annotating Floway-owned opaque blobs after unwrap so
// downstream ingress projection can restore or strip blobs for a chosen target
// without adding cross-stage pipeline keys or leaking onto JSON wire output.
const OPAQUE_BLOB_AFFINITY: unique symbol = Symbol('floway.opaqueBlobAffinity');

export interface OpaqueBlobAffinity {
  readonly originalValue?: string;
  readonly syntheticItem?: true;
  readonly compatibility: OpaqueBlobCompatibilityIdentity;
}

type OpaqueBlobAffinitySlots = Readonly<Record<string, OpaqueBlobAffinity | undefined>>;

type WithOpaqueBlobAffinity = {
  readonly [OPAQUE_BLOB_AFFINITY]?: OpaqueBlobAffinitySlots;
};

export const hasOpaqueBlobAffinity = (value: object): boolean => OPAQUE_BLOB_AFFINITY in value;

export const readOpaqueBlobAffinitySlots = (
  value: object,
): OpaqueBlobAffinitySlots | undefined =>
  (value as WithOpaqueBlobAffinity)[OPAQUE_BLOB_AFFINITY];

export const withOpaqueBlobAffinity = <T extends object>(
  value: T,
  slots: OpaqueBlobAffinitySlots,
): T => ({ ...value, [OPAQUE_BLOB_AFFINITY]: slots });

export const stripOpaqueBlobAffinity = <T extends object>(value: T): T => {
  if (!(OPAQUE_BLOB_AFFINITY in value)) return value;
  const { [OPAQUE_BLOB_AFFINITY]: _affinity, ...clean } = value as T & WithOpaqueBlobAffinity;
  return clean as T;
};
