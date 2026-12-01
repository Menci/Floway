import type { Hono } from 'hono';
import { tryDecodeURIComponent } from 'hono/utils/url';

import { servePipelineHttp } from './serve.ts';
import type { AuthVars } from '../../middleware/auth.ts';
import { anthropicMessagesPanicResponse } from '../pipelines/chat/anthropic-messages/lib/errors.ts';
import { geminiGenerateContentPanicResponse } from '../pipelines/chat/gemini-generate-content/lib/errors.ts';
import { openaiChatCompletionsPanicResponse } from '../pipelines/chat/openai-chat-completions/lib/errors.ts';
import { PUBLIC_DATA_PLANE_ROUTES, type PublicDataPlaneRoute } from '@floway-dev/protocols/common';
import { toInternalDebugError } from '@floway-dev/upstream';

export type DataPlaneHttpTarget =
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

export interface DataPlaneHttpRoute {
  readonly method: PublicDataPlaneRoute['method'];
  readonly paths: readonly string[];
  readonly target: DataPlaneHttpTarget;
  readonly matchPathname?: (pathname: string) => boolean;
  readonly panicResponse: (error: unknown) => Response;
}

const GEMINI_ACTION_PATH = /^\/v1(?:beta)?\/models\/(.+)$/;

const extractDecodedGeminiModelAction = (pathname: string): string | undefined => {
  const match = GEMINI_ACTION_PATH.exec(pathname);
  return match === null ? undefined : tryDecodeURIComponent(match[1]);
};

const isGeminiCountTokensPathname = (pathname: string): boolean => {
  const action = extractDecodedGeminiModelAction(pathname);
  return action !== undefined && /^.+:countTokens$/.test(action);
};

const isGeminiActionPathname = (pathname: string): boolean =>
  GEMINI_ACTION_PATH.test(pathname);

const nonChatDebugPanicResponse = (error: unknown): Response =>
  Response.json({ error: toInternalDebugError(error) }, { status: 502 });

const alphaSearchPanicResponse = (error: unknown): Response =>
  Response.json({ error: toInternalDebugError(error) }, { status: 500 });

export const DATA_PLANE_HTTP_ROUTES: readonly DataPlaneHttpRoute[] = Object.freeze([
  {
    method: PUBLIC_DATA_PLANE_ROUTES.openaiChatCompletions.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.openaiChatCompletions.paths,
    target: 'openaiChatCompletions',
    panicResponse: openaiChatCompletionsPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.openaiResponses.method,
    paths: [
      ...PUBLIC_DATA_PLANE_ROUTES.openaiResponses.paths,
      ...PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponses.paths,
    ],
    target: 'openaiResponses',
    panicResponse: openaiChatCompletionsPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.openaiResponsesCompact.method,
    paths: [
      ...PUBLIC_DATA_PLANE_ROUTES.openaiResponsesCompact.paths,
      ...PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesCompact.paths,
    ],
    target: 'openaiResponsesCompact',
    panicResponse: openaiChatCompletionsPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.anthropicMessages.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.anthropicMessages.paths,
    target: 'anthropicMessages',
    panicResponse: anthropicMessagesPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.anthropicMessagesCountTokens.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.anthropicMessagesCountTokens.paths,
    target: 'anthropicMessagesCountTokens',
    panicResponse: anthropicMessagesPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction.paths,
    target: 'geminiGenerateContentCountTokens',
    matchPathname: isGeminiCountTokensPathname,
    panicResponse: geminiGenerateContentPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction.paths,
    target: 'geminiGenerateContent',
    matchPathname: isGeminiActionPathname,
    panicResponse: geminiGenerateContentPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.openaiCompletions.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.openaiCompletions.paths,
    target: 'openaiCompletions',
    panicResponse: nonChatDebugPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.openaiEmbeddings.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.openaiEmbeddings.paths,
    target: 'openaiEmbeddings',
    panicResponse: nonChatDebugPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.openaiImagesGenerations.method,
    paths: [
      ...PUBLIC_DATA_PLANE_ROUTES.openaiImagesGenerations.paths,
      ...PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesGenerations.paths,
    ],
    target: 'openaiImagesGenerations',
    panicResponse: nonChatDebugPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.openaiImagesEdits.method,
    paths: [
      ...PUBLIC_DATA_PLANE_ROUTES.openaiImagesEdits.paths,
      ...PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesEdits.paths,
    ],
    target: 'openaiImagesEdits',
    panicResponse: nonChatDebugPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.openaiAudioTranscriptions.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.openaiAudioTranscriptions.paths,
    target: 'openaiAudioTranscriptions',
    panicResponse: nonChatDebugPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.cohereV1Rerank.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.cohereV1Rerank.paths,
    target: 'cohereV1Rerank',
    panicResponse: nonChatDebugPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.cohereV2Rerank.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.cohereV2Rerank.paths,
    target: 'cohereV2Rerank',
    panicResponse: nonChatDebugPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.jinaV1Rerank.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.jinaV1Rerank.paths,
    target: 'jinaV1Rerank',
    panicResponse: nonChatDebugPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.voyageV1Rerank.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.voyageV1Rerank.paths,
    target: 'voyageV1Rerank',
    panicResponse: nonChatDebugPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.typesafeSystemOne.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.typesafeSystemOne.paths,
    target: 'typesafeSystemOne',
    panicResponse: nonChatDebugPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.openAiDecisions.method,
    paths: PUBLIC_DATA_PLANE_ROUTES.openAiDecisions.paths,
    target: 'openAiDecisions',
    panicResponse: nonChatDebugPanicResponse,
  },
  {
    method: PUBLIC_DATA_PLANE_ROUTES.alphaSearch.method,
    paths: [
      ...PUBLIC_DATA_PLANE_ROUTES.alphaSearch.paths,
      ...PUBLIC_DATA_PLANE_ROUTES.codexAlphaSearch.paths,
    ],
    target: 'alphaSearch',
    panicResponse: alphaSearchPanicResponse,
  },
]);

export const matchDataPlaneHttpRoute = (
  method: string,
  url: string,
): DataPlaneHttpRoute | undefined => {
  const upperMethod = method.toUpperCase();
  const pathname = new URL(url, 'http://localhost').pathname;
  for (const route of DATA_PLANE_HTTP_ROUTES) {
    if (route.method !== upperMethod) continue;
    if (route.matchPathname !== undefined) {
      if (route.matchPathname(pathname)) return route;
      continue;
    }
    if (route.paths.includes(pathname)) return route;
  }
  return undefined;
};

export const mountDataPlaneHttpRoutes = (app: Hono<{ Variables: AuthVars }>): void => {
  const registered = new Set<string>();
  for (const route of DATA_PLANE_HTTP_ROUTES) {
    for (const path of route.paths) {
      const key = `${route.method} ${path}`;
      if (registered.has(key)) continue;
      registered.add(key);
      app.on(route.method, path, async c => {
        const matched = matchDataPlaneHttpRoute(c.req.method, c.req.url);
        if (matched === undefined) {
          throw new Error(`No data-plane HTTP route matched mounted endpoint ${c.req.method} ${c.req.url}`);
        }
        return await servePipelineHttp(c, matched);
      });
    }
  }
};
