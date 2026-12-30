// All model-list paths terminate here, `/v1beta/models` included. Registered
// plugin formatters match first against `ModelsCatalogRequestContext`; built-in
// catalog formatters run at lower priority and ignore the request path,
// identifying Gemini, Codex, Pi, OMP, TypeSafe, and Claude Code from client
// telemetry headers before falling back to Floway's public OpenAI/Anthropic
// superset.

import { isCodexUserAgent } from '../codex/catalog.ts';
import { toCodexCatalog } from '../codex/models.ts';
import { toInternalDebugError } from '../shared/internal-error.ts';
import type {
  ModelsCatalogApiKey,
  ModelsCatalogEntry,
  ModelsCatalogUser,
} from './contracts.ts';
import { isGeminiListedModel, toGeminiCatalog, toGeminiModel } from './gemini.ts';
import { isOmpUserAgent, toOmpCatalog } from './omp-catalog.ts';
import { isPiUserAgent, toPiCatalog } from './pi-catalog.ts';
import {
  applyModelsCatalogTransforms,
  matchPluginModelsCatalogFormatter,
  type ModelsCatalogRequestContextFactory,
} from './registry.ts';
import {
  agentSetupProviderSchema,
  InvalidAgentSetupEndpointError,
  normalizeAgentSetupEndpoint,
} from '@floway-dev/gateway-agent-setup-shared';
import { loadModelsCatalog, type ModelListingRepo } from '@floway-dev/gateway-catalog';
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

// Model discovery uses claude-code/<version>; inference uses claude-cli/*.
// Match the discovery UA when selecting Claude Code's catalog format.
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

const toPublicModelsResponse = (models: readonly Readonly<PublicModel>[]): PublicModelsResponse => ({
  object: 'list',
  has_more: false,
  first_id: models[0]?.id ?? null,
  last_id: models[models.length - 1]?.id ?? null,
  data: [...models],
});

const invalidRequestError = (message: string): Response =>
  Response.json({ error: { message, type: 'invalid_request_error' } }, { status: 400 });

const parseAgentSetupCatalogParams = (c: AuthedContext):
  | { readonly ok: true; readonly configuredEndpoint: string | undefined; readonly provider: string }
  | { readonly ok: false; readonly response: Response } => {
  const suppliedEndpoint = c.req.query('endpoint');
  let configuredEndpoint: string | undefined;
  if (suppliedEndpoint !== undefined) {
    // We use the configured public endpoint so reverse-proxy Host rewrites
    // cannot redirect native inference to an internal origin.
    try {
      configuredEndpoint = normalizeAgentSetupEndpoint(suppliedEndpoint);
    } catch (error) {
      if (error instanceof InvalidAgentSetupEndpointError) {
        return { ok: false, response: invalidRequestError(error.message) };
      }
      throw error;
    }
  }
  const providerResult = agentSetupProviderSchema.safeParse(c.req.query('provider') ?? 'floway');
  if (!providerResult.success) {
    return { ok: false, response: invalidRequestError('Invalid provider identifier') };
  }
  return { ok: true, configuredEndpoint, provider: providerResult.data };
};

interface BuiltinModelsCatalogFormatter {
  readonly match: (c: AuthedContext) => boolean;
  readonly format: (
    entries: readonly ModelsCatalogEntry[],
    c: AuthedContext,
  ) => Response | Promise<Response>;
}

const geminiBuiltinFormatter: BuiltinModelsCatalogFormatter = {
  match: c => isGeminiClient(c.req.raw.headers),
  format: (entries, c) => encodedJsonResponse(c.req.raw.headers, toGeminiCatalog(entries.map(entry => entry.model))),
};

const codexBuiltinFormatter: BuiltinModelsCatalogFormatter = {
  match: c => isCodexUserAgent(c.req.header('user-agent')),
  format: async (entries, c) => await encodedJsonResponse(
    c.req.raw.headers,
    await toCodexCatalog(
      entries,
      c.req.header('user-agent'),
      clientSettingsFromContext(c).codexAutoApprovalModels.value,
    ),
  ),
};

const piBuiltinFormatter: BuiltinModelsCatalogFormatter = {
  match: c => isPiUserAgent(c.req.header('user-agent')),
  format: async (entries, c) => {
    const parsed = parseAgentSetupCatalogParams(c);
    if (!parsed.ok) return parsed.response;
    const endpoint = new URL(c.req.url);
    endpoint.search = '';
    endpoint.pathname = endpoint.pathname.replace(/\/(?:v1\/)?models$/, '/v1');
    const baseUrl = parsed.configuredEndpoint !== undefined
      ? `${parsed.configuredEndpoint}/v1`
      : endpoint.toString().replace(/\/$/, '');
    return await encodedJsonResponse(
      c.req.raw.headers,
      toPiCatalog(entries.map(entry => entry.model), baseUrl, parsed.provider),
    );
  },
};

const ompBuiltinFormatter: BuiltinModelsCatalogFormatter = {
  match: c => isOmpUserAgent(c.req.header('user-agent')),
  format: async (entries, c) => {
    const parsed = parseAgentSetupCatalogParams(c);
    if (!parsed.ok) return parsed.response;
    const url = new URL(c.req.url);
    const root = url.pathname.replace(/\/(?:v1\/)?models$/, '');
    return await encodedJsonResponse(
      c.req.raw.headers,
      toOmpCatalog(entries.map(entry => entry.model), parsed.configuredEndpoint ?? `${url.origin}${root}`, parsed.provider),
    );
  },
};

const typeSafeBuiltinFormatter: BuiltinModelsCatalogFormatter = {
  match: c => isTypeSafeUserAgent(c.req.header('user-agent')),
  format: (entries, c) => encodedJsonResponse(c.req.raw.headers, toTypeSafeCatalog(entries.map(entry => entry.model))),
};

const claudeCodeBuiltinFormatter: BuiltinModelsCatalogFormatter = {
  match: c => isClaudeCodeUserAgent(c.req.header('user-agent')),
  format: (entries, c) => encodedJsonResponse(c.req.raw.headers, toClaudeCodeCatalog(entries.map(entry => entry.model))),
};

const formatDefaultModelsCatalog = (
  entries: readonly ModelsCatalogEntry[],
  c: AuthedContext,
): Promise<Response> => encodedJsonResponse(c.req.raw.headers, toPublicModelsResponse(entries.map(entry => entry.model)));

const BUILTIN_MODELS_CATALOG_FORMATTERS: readonly BuiltinModelsCatalogFormatter[] = [
  geminiBuiltinFormatter,
  codexBuiltinFormatter,
  piBuiltinFormatter,
  ompBuiltinFormatter,
  typeSafeBuiltinFormatter,
  claudeCodeBuiltinFormatter,
];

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

const resolveModelsCatalogFormatter = (
  c: AuthedContext,
  createRequestContext: ModelsCatalogRequestContextFactory,
): ((entries: readonly ModelsCatalogEntry[]) => Promise<Response>) => {
  const pluginFormatter = matchPluginModelsCatalogFormatter(createRequestContext);
  if (pluginFormatter !== undefined) return pluginFormatter;

  const format = BUILTIN_MODELS_CATALOG_FORMATTERS.find(candidate => candidate.match(c))?.format
    ?? formatDefaultModelsCatalog;
  return async entries => await format(entries, c);
};

const loadTransformedCatalog = async (
  user: User,
  upstreamIds: readonly string[] | null,
  repo: ModelListingRepo,
  createRequestContext: ModelsCatalogRequestContextFactory,
): Promise<readonly ModelsCatalogEntry[]> =>
  await applyModelsCatalogTransforms(
    await loadModelsCatalog(user, upstreamIds, repo),
    createRequestContext,
  );

const renderModelsCatalogError = (c: AuthedContext, error: unknown): Response => {
  if (isGeminiClient(c.req.raw.headers)) return geminiModelLoadError(error);
  const userAgent = c.req.header('user-agent');
  if (isPiUserAgent(userAgent) || isOmpUserAgent(userAgent)) {
    return Response.json({ error: toInternalDebugError(error) }, { status: 502 });
  }
  const message = error instanceof Error ? error.message : String(error);
  return Response.json({ error: { message, type: 'api_error' } }, { status: 502 });
};

export const serveModels = async (c: AuthedContext): Promise<Response> => {
  try {
    const user = userFromContext(c);
    const createRequestContext = createModelsCatalogRequestContextFactory(c, user);
    const format = resolveModelsCatalogFormatter(c, createRequestContext);
    const entries = await loadTransformedCatalog(
      user,
      effectiveUpstreamIdsFromContext(c),
      gatewayRuntimeBindingsFromContext(c).repo,
      createRequestContext,
    );
    return await format(entries);
  } catch (e) {
    return renderModelsCatalogError(c, e);
  }
};

export const serveGeminiModelInfo = async (c: AuthedContext): Promise<Response> => {
  const rawModelId = c.req.param('modelId');
  if (!rawModelId) return geminiError(404, 'Model not found: ');

  const modelId = rawModelId.replace(/^models\//, '');
  try {
    const user = userFromContext(c);
    const createRequestContext = createModelsCatalogRequestContextFactory(c, user);
    const entries = await loadTransformedCatalog(
      user,
      effectiveUpstreamIdsFromContext(c),
      gatewayRuntimeBindingsFromContext(c).repo,
      createRequestContext,
    );
    const entry = entries.find(
      candidate => isGeminiListedModel(candidate.model) && candidate.model.id === modelId,
    );
    if (!entry) return geminiError(404, `Model not found: ${modelId}`);
    return await encodedJsonResponse(c.req.raw.headers, toGeminiModel(entry.model));
  } catch (error) {
    return geminiModelLoadError(error);
  }
};
