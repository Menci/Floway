import type { OpaqueBlobCompatibilityIdentity } from './models.ts';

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
