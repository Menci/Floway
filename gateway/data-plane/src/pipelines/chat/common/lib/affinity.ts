import { isEqual } from 'es-toolkit';

import type { OpaqueBlobAffinity } from './opaque-blob-affinity.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { AliasRules } from '@floway-dev/gateway-contracts';
import { deriveServerSecretSubkey } from '@floway-dev/gateway-repo';
import {
  appendOpaqueTrailer,
  concatBytes,
  decodeOpaqueValue,
  encodeOpaqueValue,
  MAX_OPAQUE_TRAILER_BYTES,
  splitOpaqueTrailer,
  uint16be,
  type OpaqueValueOrigin,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';
import {
  materializeOpaqueBlobCompatibilityIdentity,
  type OpaqueBlobCompatibilityIdentity,
} from '@floway-dev/upstream-shared';

interface AffinityTarget {
  readonly upstreamId: string;
  readonly modelId: string;
  readonly rules?: AliasRules;
}

export interface AffinityIdentity extends AffinityTarget {
  readonly opaqueBlobCompatibilityIdentity: OpaqueBlobCompatibilityIdentity;
}

export interface AffinityEgressOptions {
  readonly codec: Pick<AffinityCodec, 'wrap'>;
  readonly affinity: AffinityIdentity;
}

interface AffinityData {
  readonly version: 2;
  readonly origin?: OpaqueValueOrigin;
  readonly syntheticItem?: true;
  readonly affinity: AffinityTarget;
  readonly opaqueBlobCompatibilityIdentity: OpaqueBlobCompatibilityIdentity;
}

export type DecodedAffinityBlob =
  | { readonly kind: 'foreign'; readonly value: string }
  | ({
    readonly kind: 'owned';
    readonly value?: string;
  } & AffinityData);

interface AffinityCandidateAnalysis {
  readonly requiredTargets: readonly AffinityIdentity[];
  readonly evaluateCandidate: (candidate: GatewayModelCandidate) => CandidateAffinityRanking;
}

type CandidateAffinityRanking =
  | { readonly kind: 'rejected' }
  | {
    readonly kind: 'accepted';
    readonly degrades: boolean;
    readonly preferred: boolean;
  };

export interface AffinityUnwrapResult<TPayload> {
  readonly payload: TPayload;
  readonly analysis: AffinityCandidateAnalysis;
}

type OpaqueBlobIngressAction =
  | { readonly kind: 'preserve'; readonly value: string }
  | { readonly kind: 'remove'; readonly incompatible: boolean };

const ACCEPT_ALL_AFFINITY_ANALYSIS: AffinityCandidateAnalysis = {
  requiredTargets: [],
  evaluateCandidate: () => ({
    kind: 'accepted',
    degrades: false,
    preferred: true,
  }),
};

export const toOpaqueBlobAffinity = (
  decoded: OwnedAffinityBlob,
): OpaqueBlobAffinity => ({
  ...(decoded.value !== undefined ? { originalValue: decoded.value } : {}),
  ...(decoded.syntheticItem === true ? { syntheticItem: true } : {}),
  compatibility: decoded.opaqueBlobCompatibilityIdentity,
});

export const affinityIdentityOf = (
  decoded: OwnedAffinityBlob,
): AffinityIdentity => ({
  ...decoded.affinity,
  opaqueBlobCompatibilityIdentity: decoded.opaqueBlobCompatibilityIdentity,
});

const IV_BYTES = 12;
const textEncoder = new TextEncoder();
const fatalTextDecoder = new TextDecoder('utf-8', { fatal: true });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasOnlyKeys = (value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(value).every(key => allowed.has(key));

const AFFINITY_DATA_KEYS = new Set(['version', 'origin', 'syntheticItem', 'affinity', 'opaqueBlobCompatibilityIdentity']);
const AFFINITY_TARGET_KEYS = new Set(['upstreamId', 'modelId', 'rules']);
const COMPATIBILITY_IDENTITY_KEYS = new Set(['upstreamId', 'key']);

const parseAffinityData = (value: unknown): AffinityData | null => {
  if (
    !isRecord(value)
    || value.version !== 2
    || !hasOnlyKeys(value, AFFINITY_DATA_KEYS)
    || !isRecord(value.affinity)
    || !hasOnlyKeys(value.affinity, AFFINITY_TARGET_KEYS)
  ) return null;
  const origin = value.origin;
  if (origin !== undefined && origin !== 'raw' && origin !== 'base64' && origin !== 'base64url') return null;
  const syntheticItem = value.syntheticItem;
  if (
    (syntheticItem !== undefined && syntheticItem !== true)
    || (syntheticItem === true && origin !== undefined)
  ) return null;

  const affinity = value.affinity;
  if (
    typeof affinity.upstreamId !== 'string'
    || typeof affinity.modelId !== 'string'
    || (affinity.rules !== undefined && !isRecord(affinity.rules))
  ) return null;

  const identity = value.opaqueBlobCompatibilityIdentity;
  if (
    !isRecord(identity)
    || !hasOnlyKeys(identity, COMPATIBILITY_IDENTITY_KEYS)
    || typeof identity.key !== 'string'
    || identity.key.length === 0
    || (identity.upstreamId !== undefined && typeof identity.upstreamId !== 'string')
  ) return null;

  return {
    version: 2,
    ...(origin !== undefined ? { origin } : {}),
    ...(syntheticItem === true ? { syntheticItem: true } : {}),
    affinity: {
      upstreamId: affinity.upstreamId,
      modelId: affinity.modelId,
      ...(affinity.rules !== undefined ? { rules: affinity.rules as AliasRules } : {}),
    },
    opaqueBlobCompatibilityIdentity: {
      ...(identity.upstreamId !== undefined ? { upstreamId: identity.upstreamId } : {}),
      key: identity.key,
    },
  };
};

const ownedBuffer = (bytes: Uint8Array): ArrayBuffer => new Uint8Array(bytes).buffer;

const authenticatedCarrierData = (domain: string, original: Uint8Array): Uint8Array => {
  const domainBytes = textEncoder.encode(domain);
  if (domainBytes.length > MAX_OPAQUE_TRAILER_BYTES) {
    throw new RangeError('Affinity carrier domain exceeds the 2-byte length marker');
  }
  return concatBytes(uint16be(domainBytes.length), domainBytes, original);
};

export class AffinityCodec {
  readonly #key: Promise<CryptoKey>;

  constructor(serverSecret: string) {
    this.#key = crypto.subtle.importKey(
      'raw',
      deriveServerSecretSubkey(serverSecret, 'affinity'),
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  }

  async wrap(
    value: string | undefined,
    identity: AffinityIdentity,
    domain: string,
    options: { readonly syntheticItem?: true } = {},
  ): Promise<string> {
    if (options.syntheticItem === true && value !== undefined) {
      throw new TypeError('A synthetic affinity item cannot carry an original value');
    }
    const original = value === undefined ? undefined : decodeOpaqueValue(value);
    const originalBytes = original?.bytes ?? new Uint8Array();
    const { opaqueBlobCompatibilityIdentity, ...affinity } = identity;
    const data: AffinityData = {
      version: 2,
      ...(original !== undefined ? { origin: original.origin } : {}),
      ...(options.syntheticItem === true ? { syntheticItem: true } : {}),
      affinity,
      opaqueBlobCompatibilityIdentity,
    };
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: ownedBuffer(authenticatedCarrierData(domain, originalBytes)) },
      await this.#key,
      textEncoder.encode(JSON.stringify(data)),
    ));
    const encrypted = concatBytes(iv, ciphertext);
    if (encrypted.length > MAX_OPAQUE_TRAILER_BYTES) {
      throw new RangeError('Encrypted affinity data exceeds the 2-byte length marker');
    }
    return appendOpaqueTrailer(original, encrypted);
  }

  async unwrap(value: string, domain: string): Promise<DecodedAffinityBlob> {
    const framed = splitOpaqueTrailer(value, IV_BYTES + 16);
    if (framed === null) return { kind: 'foreign', value };

    const encrypted = framed.trailer;
    const original = framed.original;
    const iv = encrypted.subarray(0, IV_BYTES);
    const ciphertext = encrypted.subarray(IV_BYTES);
    const key = await this.#key;
    const additionalData = ownedBuffer(authenticatedCarrierData(domain, original));
    let data: AffinityData;
    try {
      const plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: ownedBuffer(iv), additionalData },
        key,
        ownedBuffer(ciphertext),
      );
      const parsed = parseAffinityData(JSON.parse(fatalTextDecoder.decode(plaintext)) as unknown);
      if (parsed === null) return { kind: 'foreign', value };
      data = parsed;
    } catch {
      return { kind: 'foreign', value };
    }
    if (data.origin === undefined) {
      return original.length === 0
        ? { kind: 'owned', ...data }
        : { kind: 'foreign', value };
    }
    return {
      kind: 'owned',
      value: encodeOpaqueValue(original, data.origin),
      ...data,
    };
  }
}

const sameCompatibilityIdentity = (
  left: OpaqueBlobCompatibilityIdentity,
  right: OpaqueBlobCompatibilityIdentity,
): boolean => left.upstreamId === right.upstreamId && left.key === right.key;

const candidateMatchesExactTarget = (candidate: GatewayModelCandidate, affinity: AffinityTarget): boolean =>
  candidate.upstream.id === affinity.upstreamId
  && candidate.model.id === affinity.modelId
  // Alias targets always carry a rules object, while direct candidates omit
  // it. Both shapes describe the same no-overlay variant when the object is
  // empty, which lets a pre-alias session follow its real binding after a
  // same-name alias starts shadowing that model.
  && isEqual(candidate.rules ?? {}, affinity.rules ?? {});

const candidateMatchesPhysicalTarget = (candidate: GatewayModelCandidate, affinity: AffinityTarget): boolean =>
  candidate.upstream.id === affinity.upstreamId && candidate.model.id === affinity.modelId;

export const targetCompatibilityIdentity = (
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
): OpaqueBlobCompatibilityIdentity => materializeOpaqueBlobCompatibilityIdentity(
  model.opaqueBlobCompatibilityScope,
  upstream.id,
  model.upstreamModelId,
);

export const affinityIdentity = (
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
  rules?: AliasRules,
): AffinityIdentity => ({
  upstreamId: upstream.id,
  modelId: model.id,
  ...(rules !== undefined ? { rules } : {}),
  opaqueBlobCompatibilityIdentity: targetCompatibilityIdentity(upstream, model),
});

export const projectOpaqueBlobForTarget = (
  affinity: OpaqueBlobAffinity,
  target: OpaqueBlobCompatibilityIdentity,
): OpaqueBlobIngressAction => {
  const compatible = sameCompatibilityIdentity(target, affinity.compatibility);
  if (!compatible || affinity.originalValue === undefined) {
    return { kind: 'remove', incompatible: !compatible };
  }
  return { kind: 'preserve', value: affinity.originalValue };
};

export const isIncompatibleAffinityProjection = (
  projection: OpaqueBlobIngressAction,
): boolean =>
  projection.kind === 'remove' && projection.incompatible;

type OwnedAffinityBlob = Extract<DecodedAffinityBlob, { readonly kind: 'owned' }>;

export interface OptionalAffinity {
  readonly blob: OwnedAffinityBlob;
  readonly loss: 'value' | 'reasoning' | 'item';
}

export const analyzeAffinity = (
  entries: readonly OptionalAffinity[],
  required: readonly AffinityIdentity[] = [],
  physicalPreferences: readonly AffinityIdentity[] = [],
): AffinityCandidateAnalysis => {
  if (!entries.length && !required.length) return ACCEPT_ALL_AFFINITY_ANALYSIS;
  const requiredTargets: AffinityIdentity[] = [];
  for (const identity of required) {
    if (!requiredTargets.some(existing => sameCompatibilityIdentity(
      existing.opaqueBlobCompatibilityIdentity,
      identity.opaqueBlobCompatibilityIdentity,
    ))) requiredTargets.push(identity);
  }
  const evaluate = (candidate: GatewayModelCandidate): CandidateAffinityRanking => {
    const target = targetCompatibilityIdentity(candidate.upstream, candidate.model);
    if (requiredTargets.some(identity => !sameCompatibilityIdentity(target, identity.opaqueBlobCompatibilityIdentity))) {
      return { kind: 'rejected' };
    }
    let preferred = physicalPreferences.every(identity => candidateMatchesPhysicalTarget(candidate, identity));
    let degrades = false;
    for (const { blob, loss } of entries) {
      const compatible = sameCompatibilityIdentity(target, blob.opaqueBlobCompatibilityIdentity);
      if (!compatible && (loss !== 'value' || blob.value !== undefined)) degrades = true;
      // A discarded Responses item contributes no target preference.
      if (!compatible && loss === 'item') continue;
      if (blob.value !== undefined && (!compatible || !candidateMatchesExactTarget(candidate, blob.affinity))) preferred = false;
    }
    return { kind: 'accepted', degrades, preferred };
  };
  const evaluations = new WeakMap<GatewayModelCandidate, CandidateAffinityRanking>();
  return {
    requiredTargets,
    evaluateCandidate: candidate => {
      let result = evaluations.get(candidate);
      if (!result) {
        result = evaluate(candidate);
        evaluations.set(candidate, result);
      }
      return result;
    },
  };
};

export const selectAffinityCandidates = (
  candidates: readonly GatewayModelCandidate[],
  affinity: AffinityCandidateAnalysis,
): readonly GatewayModelCandidate[] | { readonly kind: 'routing-unavailable'; readonly message: string } => {
  if (affinity.requiredTargets.length > 1) {
    return {
      kind: 'routing-unavailable',
      message: `Client-carried state requires multiple incompatible targets: ${affinity.requiredTargets.map(target => `'${target.upstreamId}/${target.modelId}'`).join(', ')}.`,
    };
  }

  const preferred: GatewayModelCandidate[] = [];
  const compatible: GatewayModelCandidate[] = [];
  const degrading: GatewayModelCandidate[] = [];
  for (const candidate of candidates) {
    const evaluation = affinity.evaluateCandidate(candidate);
    if (evaluation.kind === 'rejected') continue;
    if (evaluation.degrades) degrading.push(candidate);
    else if (evaluation.preferred) preferred.push(candidate);
    else compatible.push(candidate);
  }
  const ordered = [...preferred, ...compatible, ...degrading];
  if (affinity.requiredTargets.length === 1 && ordered.length === 0) {
    const [requiredTarget] = affinity.requiredTargets;
    return {
      kind: 'routing-unavailable',
      message: `Client-carried state requires unavailable target '${requiredTarget!.upstreamId}/${requiredTarget!.modelId}'.`,
    };
  }

  return ordered;
};
