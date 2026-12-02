import type { Hono } from 'hono';

import type { AuthedContext, AuthVars } from '../../middleware/auth.ts';
import { panicResponse } from '../pipelines/common/lib/errors.ts';
import { PUBLIC_DATA_PLANE_ROUTES } from '@floway-dev/protocols/common';

export type DataPlaneHttpRouteId =
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact'
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContent'
  | 'geminiGenerateContentCountTokens'
  | 'openaiCompletions'
  | 'openaiEmbeddings'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits'
  | 'openaiAudioTranscriptions'
  | 'cohereV1Rerank'
  | 'cohereV2Rerank'
  | 'jinaV1Rerank'
  | 'voyageV1Rerank'
  | 'typesafeSystemOne'
  | 'openAiDecisions'
  | 'alphaSearch';

export interface DataPlaneHttpRouteSpec {
  readonly id: DataPlaneHttpRouteId;
  readonly method: 'POST';
  readonly honoPaths: readonly string[];
  readonly exactPaths?: readonly string[];
  readonly matchPathname: (pathname: string) => boolean;
  readonly panicResponse: (error: unknown) => Response;
}

const GEMINI_MODEL_ACTION_PREFIX_RE = /^\/(?:v1|v1beta)\/models\/(.+)$/;

export type ParsedGeminiModelAction =
  | { readonly kind: 'ok'; readonly model: string; readonly action: string }
  | { readonly kind: 'invalid'; readonly raw: string };

export const parseGeminiModelActionPathname = (pathname: string): ParsedGeminiModelAction | null => {
  const match = GEMINI_MODEL_ACTION_PREFIX_RE.exec(pathname);
  if (match === null) return null;
  const raw = decodePathnameSegment(match[1]!);
  const separator = raw.lastIndexOf(':');
  if (separator <= 0 || separator === raw.length - 1) {
    return { kind: 'invalid', raw };
  }
  return {
    kind: 'ok',
    model: raw.slice(0, separator).replace(/^models\//, ''),
    action: raw.slice(separator + 1),
  };
};

const decodePathnameSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

const exactMatcher = (paths: readonly string[]): ((pathname: string) => boolean) => {
  const set = new Set(paths);
  return pathname => set.has(pathname);
};

const openaiPanic = (error: unknown): Response => panicResponse(error, 'openai', 500);
const openaiUpstreamPanic = (error: unknown): Response => panicResponse(error, 'openai', 502);
const anthropicPanic = (error: unknown): Response => panicResponse(error, 'anthropic', 500);
const geminiPanic = (error: unknown): Response => panicResponse(error, 'gemini', 500);

const exactRoute = (
  id: DataPlaneHttpRouteId,
  paths: readonly string[],
  renderPanic: (error: unknown) => Response,
): DataPlaneHttpRouteSpec => ({
  id,
  method: 'POST',
  honoPaths: paths,
  exactPaths: paths,
  matchPathname: exactMatcher(paths),
  panicResponse: renderPanic,
});

// Single declarative route table driving both Hono registration (so unknown
// paths 404 before body reading or dump creation) and in-pipeline `httpDispatch`
// matching, binding each of the 19 data-plane HTTP pipeline routes to its pure
// pre-header `panicResponse` renderer.
export const DATA_PLANE_HTTP_ROUTES: readonly DataPlaneHttpRouteSpec[] = [
  exactRoute(
    'openaiChatCompletions',
    PUBLIC_DATA_PLANE_ROUTES.openaiChatCompletions.paths,
    openaiPanic,
  ),
  exactRoute(
    'openaiResponses',
    [...PUBLIC_DATA_PLANE_ROUTES.openaiResponses.paths, ...PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponses.paths],
    openaiPanic,
  ),
  exactRoute(
    'openaiResponsesCompact',
    [...PUBLIC_DATA_PLANE_ROUTES.openaiResponsesCompact.paths, ...PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesCompact.paths],
    openaiPanic,
  ),
  exactRoute(
    'anthropicMessages',
    PUBLIC_DATA_PLANE_ROUTES.anthropicMessages.paths,
    anthropicPanic,
  ),
  exactRoute(
    'anthropicMessagesCountTokens',
    PUBLIC_DATA_PLANE_ROUTES.anthropicMessagesCountTokens.paths,
    anthropicPanic,
  ),
  {
    id: 'geminiGenerateContent',
    method: 'POST',
    honoPaths: PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction.paths,
    matchPathname: pathname => {
      const parsed = parseGeminiModelActionPathname(pathname);
      return parsed !== null && (parsed.kind === 'invalid' || parsed.action !== 'countTokens');
    },
    panicResponse: geminiPanic,
  },
  {
    id: 'geminiGenerateContentCountTokens',
    method: 'POST',
    honoPaths: PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction.paths,
    matchPathname: pathname => {
      const parsed = parseGeminiModelActionPathname(pathname);
      return parsed !== null && parsed.kind === 'ok' && parsed.action === 'countTokens';
    },
    panicResponse: geminiPanic,
  },
  exactRoute(
    'openaiCompletions',
    PUBLIC_DATA_PLANE_ROUTES.openaiCompletions.paths,
    openaiUpstreamPanic,
  ),
  exactRoute(
    'openaiEmbeddings',
    PUBLIC_DATA_PLANE_ROUTES.openaiEmbeddings.paths,
    openaiUpstreamPanic,
  ),
  exactRoute(
    'openaiImagesGenerations',
    [...PUBLIC_DATA_PLANE_ROUTES.openaiImagesGenerations.paths, ...PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesGenerations.paths],
    openaiUpstreamPanic,
  ),
  exactRoute(
    'openaiImagesEdits',
    [...PUBLIC_DATA_PLANE_ROUTES.openaiImagesEdits.paths, ...PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesEdits.paths],
    openaiUpstreamPanic,
  ),
  exactRoute(
    'openaiAudioTranscriptions',
    PUBLIC_DATA_PLANE_ROUTES.openaiAudioTranscriptions.paths,
    openaiUpstreamPanic,
  ),
  exactRoute(
    'cohereV1Rerank',
    PUBLIC_DATA_PLANE_ROUTES.cohereV1Rerank.paths,
    openaiUpstreamPanic,
  ),
  exactRoute(
    'cohereV2Rerank',
    PUBLIC_DATA_PLANE_ROUTES.cohereV2Rerank.paths,
    openaiUpstreamPanic,
  ),
  exactRoute(
    'jinaV1Rerank',
    PUBLIC_DATA_PLANE_ROUTES.jinaV1Rerank.paths,
    openaiUpstreamPanic,
  ),
  exactRoute(
    'voyageV1Rerank',
    PUBLIC_DATA_PLANE_ROUTES.voyageV1Rerank.paths,
    openaiUpstreamPanic,
  ),
  exactRoute(
    'typesafeSystemOne',
    PUBLIC_DATA_PLANE_ROUTES.typesafeSystemOne.paths,
    openaiUpstreamPanic,
  ),
  exactRoute(
    'openAiDecisions',
    PUBLIC_DATA_PLANE_ROUTES.openAiDecisions.paths,
    openaiUpstreamPanic,
  ),
  exactRoute(
    'alphaSearch',
    [...PUBLIC_DATA_PLANE_ROUTES.alphaSearch.paths, ...PUBLIC_DATA_PLANE_ROUTES.codexAlphaSearch.paths],
    openaiPanic,
  ),
];

export const DATA_PLANE_HTTP_ROUTES_BY_ID: Readonly<Record<DataPlaneHttpRouteId, DataPlaneHttpRouteSpec>> =
  Object.fromEntries(DATA_PLANE_HTTP_ROUTES.map(route => [route.id, route])) as Readonly<Record<DataPlaneHttpRouteId, DataPlaneHttpRouteSpec>>;

const EXACT_ROUTE_INDEX = new Map<string, DataPlaneHttpRouteSpec>();
const PATTERN_ROUTES: DataPlaneHttpRouteSpec[] = [];

for (const route of DATA_PLANE_HTTP_ROUTES) {
  if (route.exactPaths !== undefined) {
    for (const path of route.exactPaths) {
      EXACT_ROUTE_INDEX.set(`${route.method} ${path}`, route);
    }
  } else {
    PATTERN_ROUTES.push(route);
  }
}

export const matchDataPlaneHttpRoute = (method: string, pathname: string): DataPlaneHttpRouteSpec | null => {
  const upper = method.toUpperCase();
  const exact = EXACT_ROUTE_INDEX.get(`${upper} ${pathname}`);
  if (exact !== undefined) return exact;
  for (const route of PATTERN_ROUTES) {
    if (route.method === upper && route.matchPathname(pathname)) return route;
  }
  return null;
};

// Registers every Hono path once from `DATA_PLANE_HTTP_ROUTES`. Non-shared
// paths pass their exact route spec directly to avoid redundant re-matching;
// shared paths (Gemini's `:modelAction` routes) resolve per-request via
// `matchDataPlaneHttpRoute`.
export const mountDataPlaneHttpRoutes = (
  app: Hono<{ Variables: AuthVars }>,
  handler: (c: AuthedContext, route: DataPlaneHttpRouteSpec) => Promise<Response>,
): void => {
  const grouped = new Map<string, { readonly method: 'POST'; readonly path: string; readonly routes: DataPlaneHttpRouteSpec[] }>();
  for (const route of DATA_PLANE_HTTP_ROUTES) {
    for (const path of route.honoPaths) {
      const key = `${route.method} ${path}`;
      const existing = grouped.get(key);
      if (existing !== undefined) {
        existing.routes.push(route);
      } else {
        grouped.set(key, { method: route.method, path, routes: [route] });
      }
    }
  }

  for (const { method, path, routes } of grouped.values()) {
    if (routes.length === 1) {
      const [sole] = routes;
      app.on(method, path, c => handler(c, sole!));
    } else {
      const fallbackRoute = routes[0]!;
      app.on(method, path, c => {
        const matched = matchDataPlaneHttpRoute(c.req.method, new URL(c.req.url).pathname) ?? fallbackRoute;
        return handler(c, matched);
      });
    }
  }
};
