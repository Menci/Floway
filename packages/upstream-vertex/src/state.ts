// Gateway-managed Vertex AI state persisted in `upstreams.state_json` so
// minted OAuth access tokens survive worker restarts and cold isolates.

import { isRecord } from '@floway-dev/upstream';

export interface VertexAccessTokenEntry {
  token: string;
  expiresAt: number;
}

export interface VertexUpstreamState {
  accessToken: VertexAccessTokenEntry | null;
}

const ALLOWED_STATE_KEYS: Record<keyof VertexUpstreamState, true> = {
  accessToken: true,
};

const ALLOWED_TOKEN_KEYS: Record<keyof VertexAccessTokenEntry, true> = {
  token: true,
  expiresAt: true,
};

const assertVertexAccessTokenEntry = (value: unknown): void => {
  if (!isRecord(value)) throw new TypeError('VertexUpstreamState.accessToken must be a plain object');
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(ALLOWED_TOKEN_KEYS, key)) {
      throw new TypeError(`VertexUpstreamState.accessToken has unexpected key '${key}'`);
    }
  }
  if (typeof value.token !== 'string' || value.token === '') {
    throw new TypeError('VertexUpstreamState.accessToken.token must be a non-empty string');
  }
  if (typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt)) {
    throw new TypeError('VertexUpstreamState.accessToken.expiresAt must be a finite number');
  }
};

export function assertVertexUpstreamState(value: unknown): asserts value is VertexUpstreamState {
  if (!isRecord(value)) throw new TypeError('VertexUpstreamState must be a plain object');
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(ALLOWED_STATE_KEYS, key)) {
      throw new TypeError(`VertexUpstreamState has unexpected key '${key}'`);
    }
  }
  if (value.accessToken !== null && value.accessToken !== undefined) {
    assertVertexAccessTokenEntry(value.accessToken);
  }
}

export const readVertexUpstreamState = (raw: unknown): VertexUpstreamState => {
  if (raw === null || raw === undefined) return { accessToken: null };
  assertVertexUpstreamState(raw);
  return {
    accessToken: raw.accessToken ?? null,
  };
};
