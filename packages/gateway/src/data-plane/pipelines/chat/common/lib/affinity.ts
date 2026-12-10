import { isEqual } from 'es-toolkit';

import { getRepo } from '../../../../../repo/index.ts';
import type { Repo } from '../../../../../repo/types.ts';
import { serverSecretBytes } from '../../../../../shared/server-secret.ts';
import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import {
  appendOpaqueTrailer,
  concatBytes,
  decodeOpaqueValue,
  encodeOpaqueValue,
  materializeOpaqueBlobCompatibilityIdentity,
  MAX_OPAQUE_TRAILER_BYTES,
  splitOpaqueTrailer,
  uint16be,
  type AliasRules,
  type OpaqueBlobAffinity,
  type OpaqueBlobCompatibilityIdentity,
  type OpaqueValueOrigin,
} from '@floway-dev/protocols/common';
import type { UpstreamModel, UpstreamSnapshot } from '@floway-dev/upstream';

export type { OpaqueBlobCompatibilityIdentity } from '@floway-dev/protocols/common';

export interface AffinityTarget {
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

interface AffinityDataV1 {
  readonly version: 1;
  readonly origin?: OpaqueValueOrigin;
  readonly syntheticItem?: true;
  readonly affinity: AffinityTarget;
}

interface AffinityDataV2 {
  readonly version: 2;
  readonly origin?: OpaqueValueOrigin;
  readonly syntheticItem?: true;
  readonly affinity: AffinityTarget;
  readonly opaqueBlobCompatibilityIdentity: OpaqueBlobCompatibilityIdentity;
}

type AffinityData = AffinityDataV1 | AffinityDataV2;

export type LegacyAffinityIdentityResolver = (
  affinity: AffinityTarget,
) => Promise<OpaqueBlobCompatibilityIdentity | undefined>;

export type DecodedAffinityBlob =
  | { readonly kind: 'foreign'; readonly value: string }
  | ({
    readonly kind: 'owned';
    readonly value?: string;
    readonly opaqueBlobCompatibilityIdentity: OpaqueBlobCompatibilityIdentity;
  } & AffinityData);

export interface AffinityCandidateAnalysis {
  readonly requiredTargets: readonly AffinityIdentity[];
  readonly evaluateCandidate: (candidate: GatewayModelCandidate) => CandidateAffinityRanking;
}

export type CandidateAffinityRanking =
  | { readonly kind: 'rejected' }
  | {
    readonly kind: 'accepted';
    readonly degrades: boolean;
    readonly preferred?: boolean;
  };

export interface AffinityUnwrapResult<TPayload> {
  readonly payload: TPayload;
  readonly analysis: AffinityCandidateAnalysis;
}

export interface AffinitySelectionFailure {
  readonly kind: 'routing-unavailable';
  readonly message: string;
}

export type OptionalAffinityBlobProjection =
  | { readonly kind: 'preserve'; readonly value: string; readonly preferred: boolean }
  | { readonly kind: 'remove'; readonly incompatible: boolean; readonly degrades: boolean; readonly preferred: boolean };

export type RequiredAffinityBlobProjection =
  | OptionalAffinityBlobProjection
  | { readonly kind: 'reject'; readonly requiredTarget: AffinityIdentity };

export type OpaqueBlobIngressAction =
  | { readonly kind: 'preserve'; readonly value: string }
  | { readonly kind: 'remove'; readonly incompatible: boolean };

export const ACCEPT_ALL_AFFINITY_ANALYSIS: AffinityCandidateAnalysis = {
  requiredTargets: [],
  evaluateCandidate: () => ({
    kind: 'accepted',
    degrades: false,
    preferred: true,
  }),
};

export const toOpaqueBlobAffinity = (
  decoded: Extract<DecodedAffinityBlob, { readonly kind: 'owned' }>,
): OpaqueBlobAffinity => ({
  ...(decoded.value !== undefined ? { originalValue: decoded.value } : {}),
  ...(decoded.syntheticItem === true ? { syntheticItem: true } : {}),
  compatibility: decoded.opaqueBlobCompatibilityIdentity,
});

export const affinityIdentityOf = (
  decoded: Extract<DecodedAffinityBlob, { readonly kind: 'owned' }>,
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

const AFFINITY_DATA_V1_KEYS = new Set(['version', 'origin', 'syntheticItem', 'affinity']);
const AFFINITY_DATA_V2_KEYS = new Set([...AFFINITY_DATA_V1_KEYS, 'opaqueBlobCompatibilityIdentity']);
const AFFINITY_TARGET_KEYS = new Set(['upstreamId', 'modelId', 'rules']);
const COMPATIBILITY_IDENTITY_KEYS = new Set(['upstreamId', 'key']);

const parseAffinityData = (value: unknown): AffinityData | null => {
  if (
    !isRecord(value)
    || (value.version !== 1 && value.version !== 2)
    || !hasOnlyKeys(value, value.version === 1 ? AFFINITY_DATA_V1_KEYS : AFFINITY_DATA_V2_KEYS)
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

  const parsedAffinity: AffinityTarget = {
    upstreamId: affinity.upstreamId,
    modelId: affinity.modelId,
    ...(affinity.rules !== undefined ? { rules: affinity.rules as AliasRules } : {}),
  };
  if (value.version === 2) {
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
      affinity: parsedAffinity,
      opaqueBlobCompatibilityIdentity: {
        ...(identity.upstreamId !== undefined ? { upstreamId: identity.upstreamId } : {}),
        key: identity.key,
      },
    };
  }
  return {
    version: 1,
    ...(origin !== undefined ? { origin } : {}),
    ...(syntheticItem === true ? { syntheticItem: true } : {}),
    affinity: parsedAffinity,
  };
};

const ownedBuffer = (bytes: Uint8Array): ArrayBuffer => new Uint8Array(bytes).buffer;

const deriveAffinityKey = async (serverSecret: Uint8Array): Promise<CryptoKey> => {
  const root = await crypto.subtle.importKey(
    'raw',
    ownedBuffer(serverSecret),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: ownedBuffer(textEncoder.encode('Floway server secret v1')),
      info: ownedBuffer(textEncoder.encode('client-carried affinity v1')),
    },
    root,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
};

const authenticatedCarrierData = (domain: string, original: Uint8Array): Uint8Array => {
  const domainBytes = textEncoder.encode(domain);
  if (domainBytes.length > MAX_OPAQUE_TRAILER_BYTES) {
    throw new RangeError('Affinity carrier domain exceeds the 2-byte length marker');
  }
  return concatBytes(uint16be(domainBytes.length), domainBytes, original);
};

export const createLegacyAffinityIdentityResolver = (
  repo: Pick<Repo, 'upstreamModels'> = getRepo(),
): LegacyAffinityIdentityResolver => async affinity => {
  const model = await repo.upstreamModels.getByKey(affinity.upstreamId, affinity.modelId, 'chat');
  if (model === null) return undefined;
  return materializeOpaqueBlobCompatibilityIdentity(
    model.opaqueBlobCompatibilityScope,
    affinity.upstreamId,
    model.upstreamModelId,
  );
};

export class AffinityCodec {
  readonly #key: Promise<CryptoKey>;
  readonly #resolveLegacyIdentity: LegacyAffinityIdentityResolver;
  readonly #legacyIdentities = new Map<string, Promise<OpaqueBlobCompatibilityIdentity | undefined>>();

  constructor(
    serverSecret: string,
    resolveLegacyIdentity: LegacyAffinityIdentityResolver = async () => undefined,
  ) {
    this.#key = deriveAffinityKey(serverSecretBytes(serverSecret));
    this.#resolveLegacyIdentity = resolveLegacyIdentity;
  }

  #legacyIdentity(affinity: AffinityTarget): Promise<OpaqueBlobCompatibilityIdentity | undefined> {
    const key = `${affinity.upstreamId}\0${affinity.modelId}`;
    const existing = this.#legacyIdentities.get(key);
    if (existing !== undefined) return existing;
    const resolving = this.#resolveLegacyIdentity(affinity);
    this.#legacyIdentities.set(key, resolving);
    resolving.catch(() => this.#legacyIdentities.delete(key));
    return resolving;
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
    const data: AffinityDataV2 = {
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
    const opaqueBlobCompatibilityIdentity = data.version === 2
      ? data.opaqueBlobCompatibilityIdentity
      : await this.#legacyIdentity(data.affinity) ?? {
        upstreamId: data.affinity.upstreamId,
        key: data.affinity.modelId,
      };
    if (data.origin === undefined) {
      return original.length === 0
        ? { kind: 'owned', ...data, opaqueBlobCompatibilityIdentity }
        : { kind: 'foreign', value };
    }
    return {
      kind: 'owned',
      value: encodeOpaqueValue(original, data.origin),
      ...data,
      opaqueBlobCompatibilityIdentity,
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
  aliasRules?: AliasRules,
): AffinityIdentity => ({
  upstreamId: upstream.id,
  modelId: model.id,
  ...(aliasRules !== undefined ? { rules: aliasRules } : {}),
  opaqueBlobCompatibilityIdentity: targetCompatibilityIdentity(upstream, model),
});

export const candidateSatisfiesAffinityIdentity = (
  candidate: GatewayModelCandidate,
  target: AffinityIdentity,
): boolean => sameCompatibilityIdentity(
  targetCompatibilityIdentity(candidate.upstream, candidate.model),
  target.opaqueBlobCompatibilityIdentity,
);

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

export const projectOptionalAffinityBlob = (
  decoded: DecodedAffinityBlob,
  candidate: GatewayModelCandidate,
): OptionalAffinityBlobProjection => {
  if (decoded.kind === 'foreign') return { kind: 'preserve', value: decoded.value, preferred: true };
  const target: AffinityIdentity = {
    ...decoded.affinity,
    opaqueBlobCompatibilityIdentity: decoded.opaqueBlobCompatibilityIdentity,
  };
  const compatible = candidateSatisfiesAffinityIdentity(candidate, target);
  const preferred = compatible && candidateMatchesExactTarget(candidate, decoded.affinity);
  if (!compatible || decoded.value === undefined) {
    return {
      kind: 'remove',
      incompatible: !compatible,
      degrades: decoded.value !== undefined,
      preferred: decoded.value === undefined || preferred,
    };
  }
  return { kind: 'preserve', value: decoded.value, preferred };
};

export const isIncompatibleAffinityProjection = (
  projection: OptionalAffinityBlobProjection | OpaqueBlobIngressAction,
): boolean =>
  projection.kind === 'remove' && projection.incompatible;

export const incompatibleReasoningParts = <Part>(
  parts: readonly Part[],
  projections: ReadonlyMap<number, OptionalAffinityBlobProjection | OpaqueBlobIngressAction>,
  isReasoning: (part: Part) => boolean,
): ReadonlySet<number> => {
  const dropped = new Set<number>();
  if (![...projections.values()].some(isIncompatibleAffinityProjection)) return dropped;
  // An unmarked part shares its assistant turn's affinity. An explicit
  // carrier takes precedence, including a foreign signature we cannot classify.
  for (const [index, part] of parts.entries()) {
    if (!isReasoning(part)) continue;
    const projection = projections.get(index);
    if (projection === undefined || isIncompatibleAffinityProjection(projection)) dropped.add(index);
  }
  return dropped;
};

export const projectRequiredAffinityBlob = (
  decoded: DecodedAffinityBlob,
  candidate: GatewayModelCandidate,
): RequiredAffinityBlobProjection => {
  if (decoded.kind === 'foreign') return { kind: 'preserve', value: decoded.value, preferred: true };
  const target: AffinityIdentity = {
    ...decoded.affinity,
    opaqueBlobCompatibilityIdentity: decoded.opaqueBlobCompatibilityIdentity,
  };
  if (!candidateSatisfiesAffinityIdentity(candidate, target)) return { kind: 'reject', requiredTarget: target };
  const preferred = candidateMatchesPhysicalTarget(candidate, decoded.affinity);
  if (decoded.value === undefined) return { kind: 'remove', incompatible: false, degrades: false, preferred };
  return { kind: 'preserve', value: decoded.value, preferred };
};

export const defineAffinityAnalysis = (
  requiredTargets: readonly AffinityIdentity[],
  evaluate: (candidate: GatewayModelCandidate) => CandidateAffinityRanking,
): AffinityCandidateAnalysis => {
  const uniqueRequiredTargets: AffinityIdentity[] = [];
  for (const target of requiredTargets) {
    if (!uniqueRequiredTargets.some(existing => sameCompatibilityIdentity(
      existing.opaqueBlobCompatibilityIdentity,
      target.opaqueBlobCompatibilityIdentity,
    ))) uniqueRequiredTargets.push(target);
  }
  const evaluations = new WeakMap<GatewayModelCandidate, CandidateAffinityRanking>();
  return {
    requiredTargets: uniqueRequiredTargets,
    evaluateCandidate: candidate => {
      const existing = evaluations.get(candidate);
      if (existing !== undefined) return existing;
      const candidateEvaluation = evaluate(candidate);
      const satisfiesRequirements = uniqueRequiredTargets.every(target =>
        candidateSatisfiesAffinityIdentity(candidate, target));
      if ((candidateEvaluation.kind === 'accepted') !== satisfiesRequirements) {
        throw new Error('Affinity candidate evaluation disagrees with the request requirement analysis');
      }
      if (candidateEvaluation.kind === 'rejected') {
        evaluations.set(candidate, candidateEvaluation);
        return candidateEvaluation;
      }
      const accepted: CandidateAffinityRanking = {
        kind: 'accepted',
        degrades: candidateEvaluation.degrades,
        preferred: candidateEvaluation.preferred !== false,
      };
      evaluations.set(candidate, accepted);
      return accepted;
    },
  };
};

export const selectAffinityCandidates = (
  candidates: readonly GatewayModelCandidate[],
  affinity: AffinityCandidateAnalysis,
): readonly GatewayModelCandidate[] | AffinitySelectionFailure => {
  if (affinity.requiredTargets.length > 1) {
    return {
      kind: 'routing-unavailable',
      message: `Client-carried state requires multiple incompatible targets: ${affinity.requiredTargets.map(target => `'${target.upstreamId}/${target.modelId}'`).join(', ')}.`,
    };
  }

  const accepted: Array<{
    readonly candidate: GatewayModelCandidate;
    readonly evaluation: Extract<CandidateAffinityRanking, { readonly kind: 'accepted' }>;
  }> = [];
  for (const candidate of candidates) {
    const evaluation = affinity.evaluateCandidate(candidate);
    if (evaluation.kind === 'accepted') accepted.push({ candidate, evaluation });
  }
  if (affinity.requiredTargets.length === 1 && accepted.length === 0) {
    const [requiredTarget] = affinity.requiredTargets;
    return {
      kind: 'routing-unavailable',
      message: `Client-carried state requires unavailable target '${requiredTarget!.upstreamId}/${requiredTarget!.modelId}'.`,
    };
  }

  const preferred: typeof accepted = [];
  const compatible: typeof accepted = [];
  const degrading: typeof accepted = [];
  for (const item of accepted) {
    if (item.evaluation.degrades) degrading.push(item);
    else if (item.evaluation.preferred) preferred.push(item);
    else compatible.push(item);
  }
  const ordered = preferred.length === 0 && compatible.length === 0
    ? accepted
    : [...preferred, ...compatible, ...degrading];
  return ordered.map(item => item.candidate);
};
