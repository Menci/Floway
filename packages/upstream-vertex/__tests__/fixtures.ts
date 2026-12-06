import { stubUpstreamRuntimeRepo } from '@floway-dev/test-utils';
import type { FetchInit, UpstreamRecord, UpstreamRuntimeRepo } from '@floway-dev/upstream';
import { isReplayableBody } from '@floway-dev/upstream';

let counter = 0;

export const nextUpstreamId = (): string => `up_vertex_${++counter}`;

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

export const serviceAccountKeyPair = async (overrides: Record<string, unknown> = {}): Promise<{ credentials: string; privateKeyId: string; publicKey: CryptoKey }> => {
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
    ...overrides,
  });
  return { credentials, privateKeyId, publicKey: pair.publicKey };
};

export const vertexRecord = (config: Record<string, unknown>, id = nextUpstreamId(), state: unknown = null): UpstreamRecord => ({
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
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
});

export const vertexRuntimeRepo = (initial: UpstreamRecord): {
  repo: UpstreamRuntimeRepo;
  getState: () => unknown;
  setState: (state: unknown) => void;
} => {
  let stored: UpstreamRecord & { version: number } = { ...structuredClone(initial), version: 1 };
  const repo = stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async id => (id === stored.id ? structuredClone(stored) : null),
      saveState: async (id, mutate) => {
        if (id !== stored.id) return;
        const resolved = mutate(structuredClone(stored.state), stored.version);
        stored = { ...stored, state: structuredClone(resolved), version: stored.version + 1 };
      },
    },
  });
  return {
    repo,
    getState: () => structuredClone(stored.state),
    setState: state => { stored = { ...stored, state: structuredClone(state) }; },
  };
};

export const bodyText = async (init: FetchInit): Promise<string> => {
  const body = init.body;
  if (typeof body === 'string') return body;
  if (isReplayableBody(body)) return await new Response(body.open()).text();
  throw new Error(`Unexpected request body: ${String(body)}`);
};

export interface SeenRequest {
  url: string;
  headers: Headers;
  body: string;
}

// Answers Google's token endpoint with a fresh token per exchange and every
// other request with `respond`, recording both.
export const recordingFetcher = (respond: (request: SeenRequest) => Response = () => new Response('{"error":"stop"}', { status: 400 })) => {
  const token: SeenRequest[] = [];
  const api: SeenRequest[] = [];
  const fetcher = async (url: string, init: FetchInit): Promise<Response> => {
    const request = { url, headers: new Headers(init.headers), body: await bodyText(init) };
    if (url === 'https://oauth2.googleapis.com/token' || url === 'https://accounts.google.com/o/oauth2/token') {
      token.push(request);
      return Response.json({ access_token: `ya29.token-${token.length}`, expires_in: 3599, token_type: 'Bearer' });
    }
    api.push(request);
    return respond(request);
  };
  return { fetcher, token, api };
};
