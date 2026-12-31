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

const assertClosedRecord = (
  value: unknown,
  where: string,
  allowed: Record<string, true>,
): Record<string, unknown> => {
  if (!isRecord(value)) throw new TypeError(`${where} must be a plain object`);
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(allowed, key)) {
      throw new TypeError(`${where} has unexpected key '${key}'`);
    }
  }
  return value;
};

const readVertexAccessTokenEntry = (value: unknown): VertexAccessTokenEntry => {
  const record = assertClosedRecord(value, 'VertexUpstreamState.accessToken', ALLOWED_TOKEN_KEYS);
  if (typeof record.token !== 'string' || record.token === '') {
    throw new TypeError('VertexUpstreamState.accessToken.token must be a non-empty string');
  }
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)) {
    throw new TypeError('VertexUpstreamState.accessToken.expiresAt must be a finite number');
  }
  return { token: record.token, expiresAt: record.expiresAt };
};

export const readVertexUpstreamState = (raw: unknown): VertexUpstreamState => {
  if (raw === null) return { accessToken: null };
  const record = assertClosedRecord(raw, 'VertexUpstreamState', ALLOWED_STATE_KEYS);
  return {
    accessToken: record.accessToken === null ? null : readVertexAccessTokenEntry(record.accessToken),
  };
};
