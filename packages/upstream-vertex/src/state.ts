// Gateway-managed Vertex AI upstream state, persisted in upstreams.state_json.
// Holds the minted OAuth access token so cold isolates and worker restarts
// reuse a valid bearer instead of exchanging credentials on every cold start.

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

const assertVertexAccessTokenEntry = (value: unknown, where: string): void => {
  if (!isRecord(value)) throw new TypeError(`${where} must be a plain object`);
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(ALLOWED_TOKEN_KEYS, key)) {
      throw new TypeError(`${where} has unexpected key '${key}'`);
    }
  }
  if (typeof value.token !== 'string' || value.token === '') {
    throw new TypeError(`${where}.token must be a non-empty string`);
  }
  if (typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt)) {
    throw new TypeError(`${where}.expiresAt must be a finite number`);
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
    assertVertexAccessTokenEntry(value.accessToken, 'VertexUpstreamState.accessToken');
  }
}

export const emptyVertexUpstreamState = (): VertexUpstreamState => ({
  accessToken: null,
});

export const readVertexUpstreamState = (raw: unknown): VertexUpstreamState => {
  if (raw === null || raw === undefined) return emptyVertexUpstreamState();
  assertVertexUpstreamState(raw);
  return {
    accessToken: raw.accessToken ?? null,
  };
};
