import type { OpaqueBlobCompatibilityIdentity } from '@floway-dev/upstream-shared';

// In-memory symbol annotating Floway-owned opaque blobs after unwrap so
// downstream ingress projection can restore or strip blobs for a chosen target
// without adding cross-stage pipeline keys or leaking onto JSON wire output.
export const OPAQUE_BLOB_AFFINITY: unique symbol = Symbol('floway.opaqueBlobAffinity');

export interface OpaqueBlobAffinity {
  readonly originalValue?: string;
  readonly syntheticItem?: true;
  readonly compatibility: OpaqueBlobCompatibilityIdentity;
}

export type OpaqueBlobAffinitySlots<Slot extends string> = Readonly<Partial<Record<Slot, OpaqueBlobAffinity>>>;

export type WithOpaqueBlobAffinity<Slot extends string> = {
  readonly [OPAQUE_BLOB_AFFINITY]?: OpaqueBlobAffinitySlots<Slot>;
};

export const hasOpaqueBlobAffinity = (value: object): boolean => OPAQUE_BLOB_AFFINITY in value;

export const readOpaqueBlobAffinitySlots = <Slot extends string>(
  value: object,
): OpaqueBlobAffinitySlots<Slot> | undefined =>
  (value as WithOpaqueBlobAffinity<Slot>)[OPAQUE_BLOB_AFFINITY];

export const withOpaqueBlobAffinity = <T extends object, Slot extends string>(
  value: T,
  slots: OpaqueBlobAffinitySlots<Slot>,
): T => ({ ...value, [OPAQUE_BLOB_AFFINITY]: slots });

export const stripOpaqueBlobAffinity = <T extends object>(value: T): T => {
  if (!(OPAQUE_BLOB_AFFINITY in value)) return value;
  const { [OPAQUE_BLOB_AFFINITY]: _affinity, ...clean } = value as T & WithOpaqueBlobAffinity<string>;
  return clean as T;
};
