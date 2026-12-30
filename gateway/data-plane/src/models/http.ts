// All model-list paths terminate here, `/v1beta/models` included. Registered
// plugin formatters match first against `ModelsCatalogRequestContext`; when
// none match, built-in catalog selection ignores the request path and
// identifies Codex, Claude Code, Pi, OMP, TypeSafe, and Gemini from client
// telemetry headers, while remaining callers receive Floway's public
// OpenAI/Anthropic superset.

import { isCodexUserAgent } from '../codex/catalog.ts';
import { loadCodexCatalog } from '../codex/models.ts';
import { toInternalDebugError } from '../shared/internal-error.ts';
import type {
  ModelsCatalogApiKey,
  ModelsCatalogUser,
} from './contracts.ts';
import { loadGeminiModels } from './gemini.ts';
import { isOmpUserAgent, toOmpCatalog } from './omp-catalog.ts';
import { isPiUserAgent, toPiCatalog } from './pi-catalog.ts';
import {
  applyModelsCatalogTransforms,
  modelsCatalogRegistry,
  type ModelsCatalogRequestContextFactory,
} from './registry.ts';
import { agentSetupProviderSchema, InvalidAgentSetupEndpointError, normalizeAgentSetupEndpoint } from '@floway-dev/gateway-agent-setup-shared';
import { loadModels, type ModelListingRepo } from '@floway-dev/gateway-catalog';
import {
  isFlowayAuthHeader,
  isSensitiveHeader,
  type PublicModel,
  type PublicModelsResponse,
} from '@floway-dev/gateway-contracts';
import type { User } from '@floway-dev/gateway-repo';
import {
  apiKeyFromContext,
  clientSettingsFromContext,
  effectiveUpstreamIdsFromContext,
  encodedJsonResponse,
  gatewayRuntimeBindingsFromContext,
  userFromContext,
  type AuthedContext,
} from '@floway-dev/gateway-runtime';
import { googleRpcStatusForHttpStatus } from '@floway-dev/protocols/common';

// Anthropic's official /v1/models shape — `{data, first_id, has_more,
// last_id}` with `ModelInfo` rows — served to Claude Code CLI's `/model`
// picker. Two picker mechanics dictate the fields below.
//
// (1) The CLI's `[1m]` suffix convention — append `[1m]` to a model id and
// the CLI switches that pick to the 1M-context window — only reaches the
// picker when the discovered id itself carries the suffix; the CLI does
// not synthesize the variant on discovered ids in gateway mode. So we
// rewrite the id of every 1M-capable model on the wire. On inference, the CLI
// strips `[1m]` from the model id and pairs the request with
// `anthropic-beta: context-1m-2025-08-07`. Native Anthropic Messages dispatch carries
// that protocol signal independently of ordinary provider header allowlists;
// the suffix remains a discovery-protocol representation of the advertised
// context limit, not a cross-provider header-forwarding policy.
//
// (2) Mirroring the official shape (instead of the OpenAI-Anthropic
// superset the handler serves everyone else) also lets any future
// Anthropic-native picker consume the payload verbatim. `capabilities`
// is nullable per the SDK type; we do not track every dimension the
// SDK declares (batch, citations, code_execution, pdf_input,
// structured_outputs), so returning null is honest — contrast with
// fabricating {supported: false} rows for features we do not observe.
// CLI-side the whole object is `.strip()`ed away regardless. Similarly,
// `created_at` falls back to the epoch when the upstream never declared
// one — the least-lossy sentinel, never confuseable with a real release
// date and stable across catalog fetches.
//
// https://code.claude.com/docs/en/llm-gateway-protocol#model-discovery
// https://docs.claude.com/en/api/models-list
// https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/resources/models.ts
const toClaudeCodeCatalog = (models: readonly PublicModel[]) => {
  const CREATED_AT_UNKNOWN = '1970-01-01T00:00:00Z';
  const data = models.map(model => {
    const max = model.limits.max_context_window_tokens;
    return {
      id: max !== undefined && max >= 1_000_000 ? `${model.id}[1m]` : model.id,
      type: 'model' as const,
      display_name: model.display_name,
      created_at: model.created_at ?? CREATED_AT_UNKNOWN,
      max_input_tokens: max ?? null,
      max_tokens: model.limits.max_output_tokens ?? null,
      capabilities: null,
    };
  });
  return {
    data,
    first_id: data[0]?.id ?? null,
    has_more: false as const,
    last_id: data[data.length - 1]?.id ?? null,
  };
};

const isClaudeCodeUserAgent = (userAgent: string | undefined): boolean =>
  userAgent?.startsWith('claude-code/') ?? false;

// Both official TypeSafe SDKs (`typesafe-sdk`, `@typesafe-ai/sdk`) parse
// `/v1/models` as `{ models: [{ name, description, release_date }] }` with all
// three required, and they identify themselves as `typesafe-sdk/<version>`.
// Every other caller gets the OpenAI/Anthropic superset.
//
// `release_date` must be `YYYY-MM-DD`. A model the catalog gives no date keeps
// the epoch, the same least-lossy sentinel the Claude Code catalog uses: it
// cannot be mistaken for a real release and is stable across fetches.
// https://github.com/typesafe-ai/typesafe-sdk/blob/main/src/_schemas/models.py
// https://github.com/typesafe-ai/typesafe-typescript/blob/main/src/types.ts
const toTypeSafeCatalog = (models: readonly PublicModel[]) => ({
  models: models.map(model => ({
    name: model.id,
    description: model.display_name,
    release_date: model.created_at?.slice(0, 10) ?? '1970-01-01',
  })),
});

const isTypeSafeUserAgent = (userAgent: string | undefined): boolean =>
  userAgent?.startsWith('typesafe-sdk/') ?? false;

// Gemini's API accepts both `v1beta` and `v1` for the same REST surface, and
// official SDKs write `google-genai-sdk/<version>` to both telemetry headers
// while deprecated SDKs identify themselves via `genai-js` / `genai-py/<version>`.
// https://github.com/googleapis/js-genai/blob/8892aeace095b90805890e0fd5cfa027d87bbc70/src/_api_client.ts#L18-L21
// https://github.com/googleapis/js-genai/blob/8892aeace095b90805890e0fd5cfa027d87bbc70/src/_api_client.ts#L884-L894
// https://github.com/googleapis/python-genai/blob/ccd5dd32b14b119f7d3a3254541add6db493222c/google/genai/_api_client.py#L145-L171
// https://github.com/googleapis/go-genai/blob/9517de6ac48304ba9d0aa9914dbdc1373e7c0aae/api_client.go#L270-L323
// https://github.com/google-gemini/deprecated-generative-ai-js/blob/22acc9cd0d75d677c70776e1542034f6a106677/src/requests/request.ts#L34-L73
// https://github.com/google-gemini/deprecated-generative-ai-python/blob/7a7cc5474ddaa0255a4410e05361028a24400abd/google/generativeai/client.py#L34-L35
const GEMINI_CLIENT_PATTERN = /(?:^|\s)(?:google-genai-sdk|genai-js|genai-py)\//;

export const isGeminiClient = (headers: Headers): boolean =>
  GEMINI_CLIENT_PATTERN.test(`${headers.get('user-agent') ?? ''} ${headers.get('x-goog-api-client') ?? ''}`);

const geminiError = (status: number, message: string): Response =>
  Response.json(
    { error: { code: status, message, status: googleRpcStatusForHttpStatus(status) } },
    { status: status as 400 | 404 | 500 | 502 },
  );

const geminiModelLoadError = (error: unknown): Response =>
  geminiError(502, error instanceof Error ? error.message : String(error));

const createModelsCatalogRequestContextFactory = (
  c: AuthedContext,
  rawUser: User,
): ModelsCatalogRequestContextFactory => {
  const rawApiKey = apiKeyFromContext(c);
  const rawHeaders = c.req.raw.headers;
  const rawUrl = c.req.url;
  const signal = c.req.raw.signal;
  let snapshot: {
    readonly user: ModelsCatalogUser;
    readonly apiKey: ModelsCatalogApiKey;
    readonly headers: [string, string][];
    readonly urlHref: string;
  } | undefined;

  return pluginContext => {
    if (snapshot === undefined) {
      const user: ModelsCatalogUser = Object.freeze({
        id: rawUser.id,
        username: rawUser.username,
        email: rawUser.email,
        isAdmin: rawUser.isAdmin,
      });
      const apiKey: ModelsCatalogApiKey = Object.freeze({
        id: rawApiKey.id,
        name: rawApiKey.name,
        upstreamIds: rawApiKey.upstreamIds === null ? null : Object.freeze([...rawApiKey.upstreamIds]),
      });
      const headers: [string, string][] = [];
      rawHeaders.forEach((value, name) => {
        if (!isSensitiveHeader(name) && !isFlowayAuthHeader(name)) {
          headers.push([name, value]);
        }
      });
      const sanitizedUrl = new URL(rawUrl);
      sanitizedUrl.searchParams.delete('key');
      snapshot = { user, apiKey, headers, urlHref: sanitizedUrl.href };
    }

    return Object.freeze({
      pluginId: pluginContext.pluginId,
      kv: pluginContext.kv,
      files: pluginContext.files,
      user: snapshot.user,
      apiKey: snapshot.apiKey,
      headers: new Headers(snapshot.headers),
      url: new URL(snapshot.urlHref),
      signal,
    });
  };
};

const matchModelsCatalogFormatter = (
  createRequestContext: ModelsCatalogRequestContextFactory,
) => {
  for (const entry of modelsCatalogRegistry.listFormatters()) {
    const matched: unknown = entry.formatter.match(createRequestContext(entry.pluginContext));
    if (typeof matched !== 'boolean') {
      throw new Error(`Models catalog formatter "${entry.id}" match() must return a boolean`);
    }
    if (matched) return entry;
  }
  return undefined;
};

const loadTransformedModels = async (
  user: User,
  upstreamIds: readonly string[] | null,
  repo: ModelListingRepo,
  createRequestContext: ModelsCatalogRequestContextFactory,
): Promise<PublicModel[]> =>
  await applyModelsCatalogTransforms(await loadModels(user, upstreamIds, repo), createRequestContext);

const toPublicModelsResponse = (data: PublicModel[]): PublicModelsResponse => ({
  object: 'list',
  has_more: false,
  first_id: data[0]?.id ?? null,
  last_id: data[data.length - 1]?.id ?? null,
  data,
});

export const serveModels = async (c: AuthedContext): Promise<Response> => {
  const isGemini = isGeminiClient(c.req.raw.headers);
  const userAgent = c.req.header('user-agent');
  try {
    const user = userFromContext(c);
    const createRequestContext = createModelsCatalogRequestContextFactory(c, user);
    const matchedFormatter = matchModelsCatalogFormatter(createRequestContext);
    const upstreamIds = effectiveUpstreamIdsFromContext(c);
    const { repo } = gatewayRuntimeBindingsFromContext(c);

    if (matchedFormatter !== undefined) {
      const models = await loadTransformedModels(user, upstreamIds, repo, createRequestContext);
      const response = await matchedFormatter.formatter.format(
        models,
        createRequestContext(matchedFormatter.pluginContext),
      );
      if (!(response instanceof Response)) {
        throw new Error(`Models catalog formatter "${matchedFormatter.id}" must return a Response`);
      }
      return response;
    }

    if (isGemini) {
      return await encodedJsonResponse(c.req.raw.headers, {
        models: await loadGeminiModels(user, upstreamIds, repo, createRequestContext),
      });
    }

    const suppliedEndpoint = (isPiUserAgent(userAgent) || isOmpUserAgent(userAgent)) ? c.req.query('endpoint') : undefined;
    // We use the configured public endpoint so reverse-proxy Host rewrites
    // cannot redirect native inference to an internal origin.
    const configuredEndpoint = suppliedEndpoint === undefined ? undefined : normalizeAgentSetupEndpoint(suppliedEndpoint);
    const suppliedProvider = (isPiUserAgent(userAgent) || isOmpUserAgent(userAgent)) ? c.req.query('provider') : undefined;
    const providerResult = agentSetupProviderSchema.safeParse(suppliedProvider ?? 'floway');
    if (!providerResult.success) return Response.json({ error: { type: 'invalid_request_error', message: 'Invalid provider identifier' } }, { status: 400 });
    const provider = providerResult.data;

    if (isCodexUserAgent(userAgent)) {
      return await encodedJsonResponse(c.req.raw.headers, await loadCodexCatalog(
        user,
        upstreamIds,
        repo,
        createRequestContext,
        userAgent,
        clientSettingsFromContext(c).codexAutoApprovalModels.value,
      ));
    }

    const transformedModels = await loadTransformedModels(user, upstreamIds, repo, createRequestContext);
    if (isPiUserAgent(userAgent)) {
      const endpoint = new URL(c.req.url);
      endpoint.search = '';
      endpoint.pathname = endpoint.pathname.replace(/\/(?:v1\/)?models$/, '/v1');
      const baseUrl = configuredEndpoint !== undefined ? `${configuredEndpoint}/v1` : endpoint.toString().replace(/\/$/, '');
      return await encodedJsonResponse(c.req.raw.headers, toPiCatalog(transformedModels, baseUrl, provider));
    }

    if (isOmpUserAgent(userAgent)) {
      const url = new URL(c.req.url);
      const root = url.pathname.replace(/\/(?:v1\/)?models$/, '');
      return await encodedJsonResponse(
        c.req.raw.headers,
        toOmpCatalog(toPublicModelsResponse(transformedModels), configuredEndpoint ?? `${url.origin}${root}`, provider),
      );
    }

    if (isTypeSafeUserAgent(userAgent)) return await encodedJsonResponse(c.req.raw.headers, toTypeSafeCatalog(transformedModels));

    // Model discovery uses claude-code/<version>; inference uses claude-cli/*.
    // Match the discovery UA when selecting Claude Code's catalog format.
    return await encodedJsonResponse(c.req.raw.headers, isClaudeCodeUserAgent(userAgent)
      ? toClaudeCodeCatalog(transformedModels)
      : toPublicModelsResponse(transformedModels));
  } catch (e) {
    if (e instanceof InvalidAgentSetupEndpointError) {
      return Response.json({ error: { message: e.message, type: 'invalid_request_error' } }, { status: 400 });
    }
    if (isGemini) return geminiModelLoadError(e);
    if (isPiUserAgent(userAgent) || isOmpUserAgent(userAgent)) return Response.json({ error: toInternalDebugError(e) }, { status: 502 });
    const message = e instanceof Error ? e.message : String(e);
    return Response.json({ error: { message, type: 'api_error' } }, { status: 502 });
  }
};

export const serveGeminiModelInfo = async (c: AuthedContext): Promise<Response> => {
  const rawModelId = c.req.param('modelId');
  if (!rawModelId) return geminiError(404, 'Model not found: ');

  const modelId = rawModelId.replace(/^models\//, '');
  try {
    const user = userFromContext(c);
    const createRequestContext = createModelsCatalogRequestContextFactory(c, user);
    const model = (await loadGeminiModels(
      user,
      effectiveUpstreamIdsFromContext(c),
      gatewayRuntimeBindingsFromContext(c).repo,
      createRequestContext,
    )).find(candidate => candidate.baseModelId === modelId || candidate.name === `models/${modelId}`);
    if (!model) return geminiError(404, `Model not found: ${modelId}`);
    return await encodedJsonResponse(c.req.raw.headers, model);
  } catch (error) {
    return geminiModelLoadError(error);
  }
};
