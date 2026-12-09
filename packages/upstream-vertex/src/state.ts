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

const readVertexAccessTokenEntry = (value: unknown): VertexAccessTokenEntry => {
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
  return { token: value.token, expiresAt: value.expiresAt };
};

export const readVertexUpstreamState = (raw: unknown): VertexUpstreamState => {
  if (raw === null) return { accessToken: null };
  if (!isRecord(raw)) throw new TypeError('VertexUpstreamState must be a plain object');
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(ALLOWED_STATE_KEYS, key)) {
      throw new TypeError(`VertexUpstreamState has unexpected key '${key}'`);
    }
  }
  return {
    accessToken: raw.accessToken === null ? null : readVertexAccessTokenEntry(raw.accessToken),
  };
};
