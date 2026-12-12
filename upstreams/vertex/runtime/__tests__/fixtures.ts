import { isReplayableBody, readReplayableBody, type FetchInit } from '@floway-dev/http';
import type { UpstreamRecord, UpstreamRuntimeRepo } from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo } from '@floway-dev/upstream/testing';

let counter = 0;

const nextUpstreamId = (): string => `up_vertex_${++counter}`;

export const userCredentials = (overrides: Record<string, unknown> = {}): string => JSON.stringify({
  type: 'authorized_user',
  client_id: 'client-id.apps.googleusercontent.com',
  client_secret: 'client-secret',
  refresh_token: `refresh-token-${++counter}`,
  quota_project_id: 'quota-project',
  ...overrides,
});

const pem = (label: string, der: ArrayBuffer): string => {
  const base64 = Buffer.from(der).toString('base64').replace(/.{64}/g, '$&\n');
  return `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----\n`;
};

export const serviceAccountKeyPair = async (): Promise<{ credentials: string; privateKeyId: string; publicKey: CryptoKey }> => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const privateKeyId = `key-${++counter}`;
  const credentials = JSON.stringify({
    type: 'service_account',
    project_id: 'sa-project',
    private_key_id: privateKeyId,
    private_key: pem('PRIVATE KEY', await crypto.subtle.exportKey('pkcs8', pair.privateKey)),
    client_email: 'floway@sa-project.iam.gserviceaccount.com',
    client_id: '1234567890',
    token_uri: 'https://oauth2.googleapis.com/token',
  });
  return { credentials, privateKeyId, publicKey: pair.publicKey };
};

export type VertexTestRecord = UpstreamRecord & { version: number };

export const vertexRecord = (
  config: Record<string, unknown>,
  id = nextUpstreamId(),
  state: unknown = null,
  version = 1,
): VertexTestRecord => ({
  id,
  kind: 'vertex',
  name: 'Vertex AI',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  config,
  state,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version,
});

export const vertexRuntimeRepo = (initial: VertexTestRecord): {
  repo: UpstreamRuntimeRepo;
  getState: () => unknown;
  getVersion: () => number;
  getByIdCount: () => number;
  saveStateCount: () => number;
  setVersion: (version: number, state?: unknown) => void;
} => {
  let stored: VertexTestRecord = structuredClone(initial);
  let getByIdCalls = 0;
  let saveStateCalls = 0;

  const repo = stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async id => {
        getByIdCalls += 1;
        return id === stored.id ? structuredClone(stored) : null;
      },
      saveState: async (id, mutate) => {
        saveStateCalls += 1;
        if (id !== stored.id) return;
        const resolved = mutate(structuredClone(stored.state), stored.version);
        stored = { ...stored, state: structuredClone(resolved) };
      },
    },
  });

  return {
    repo,
    getState: () => structuredClone(stored.state),
    getVersion: () => stored.version,
    getByIdCount: () => getByIdCalls,
    saveStateCount: () => saveStateCalls,
    setVersion: (version, state) => {
      stored = {
        ...stored,
        version,
        ...(state !== undefined ? { state: structuredClone(state) } : {}),
      };
    },
  };
};

const textDecoder = new TextDecoder();

const bodyText = async (init: FetchInit): Promise<string> => {
  const body = init.body;
  if (body === undefined || body === null) return '';
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return textDecoder.decode(body);
  if (isReplayableBody(body)) return textDecoder.decode(await readReplayableBody(body));
  throw new Error(`Unexpected request body: ${String(body)}`);
};

export interface SeenRequest {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

export const recordingFetcher = (
  respond: (request: SeenRequest) => Response | Promise<Response> = () => new Response('{"error":"stop"}', { status: 400 }),
  tokenRespond?: (request: SeenRequest, callIndex: number) => Response | Promise<Response>,
) => {
  const token: SeenRequest[] = [];
  const api: SeenRequest[] = [];
  const fetcher = async (url: string, init: FetchInit): Promise<Response> => {
    const request: SeenRequest = {
      url,
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: await bodyText(init),
    };
    if (url === 'https://oauth2.googleapis.com/token' || url === 'https://accounts.google.com/o/oauth2/token') {
      token.push(request);
      if (tokenRespond !== undefined) return await tokenRespond(request, token.length);
      return Response.json({ access_token: `ya29.token-${token.length}`, expires_in: 3599, token_type: 'Bearer' });
    }
    api.push(request);
    return await respond(request);
  };
  return { fetcher, token, api };
};
