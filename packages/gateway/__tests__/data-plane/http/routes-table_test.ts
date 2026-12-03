import { Hono } from 'hono';
import { describe, expect, test } from 'vitest';

import {
  DATA_PLANE_HTTP_ROUTES,
  DATA_PLANE_HTTP_ROUTES_BY_ID,
  matchDataPlaneHttpRoute,
  mountDataPlaneHttpRoutes,
  type DataPlaneHttpRouteId,
} from '../../../src/data-plane/http/routes-table.ts';
import type { AuthVars } from '../../../src/middleware/auth.ts';

describe('DATA_PLANE_HTTP_ROUTES', () => {
  test('declares all 19 data-plane HTTP routes with exact and Gemini action matching', () => {
    expect(DATA_PLANE_HTTP_ROUTES).toHaveLength(19);
    expect(Object.keys(DATA_PLANE_HTTP_ROUTES_BY_ID)).toHaveLength(19);

    const cases: readonly [string, DataPlaneHttpRouteId][] = [
      ['/v1/chat/completions', 'openaiChatCompletions'],
      ['/chat/completions', 'openaiChatCompletions'],
      ['/v1/responses', 'openaiResponses'],
      ['/responses', 'openaiResponses'],
      ['/azure-api.codex/responses', 'openaiResponses'],
      ['/v1/responses/compact', 'openaiResponsesCompact'],
      ['/responses/compact', 'openaiResponsesCompact'],
      ['/azure-api.codex/responses/compact', 'openaiResponsesCompact'],
      ['/v1/messages', 'anthropicMessages'],
      ['/messages', 'anthropicMessages'],
      ['/v1/messages/count_tokens', 'anthropicMessagesCountTokens'],
      ['/messages/count_tokens', 'anthropicMessagesCountTokens'],
      ['/v1beta/models/gemini-2.5-pro:generateContent', 'geminiGenerateContent'],
      ['/v1/models/gemini-2.5-pro:streamGenerateContent', 'geminiGenerateContent'],
      ['/v1beta/models/gemini-2.5-pro:unknownAction', 'geminiGenerateContent'],
      ['/v1beta/models/no-colon-segment', 'geminiGenerateContent'],
      ['/v1beta/models/gemini-2.5-pro:countTokens', 'geminiGenerateContentCountTokens'],
      ['/v1/models/models%2Fgemini-2.5-pro:countTokens', 'geminiGenerateContentCountTokens'],
      ['/v1/completions', 'openaiCompletions'],
      ['/completions', 'openaiCompletions'],
      ['/v1/embeddings', 'openaiEmbeddings'],
      ['/embeddings', 'openaiEmbeddings'],
      ['/v1/images/generations', 'openaiImagesGenerations'],
      ['/images/generations', 'openaiImagesGenerations'],
      ['/azure-api.codex/images/generations', 'openaiImagesGenerations'],
      ['/v1/images/edits', 'openaiImagesEdits'],
      ['/images/edits', 'openaiImagesEdits'],
      ['/azure-api.codex/images/edits', 'openaiImagesEdits'],
      ['/v1/audio/transcriptions', 'openaiAudioTranscriptions'],
      ['/v1/rerank', 'cohereV1Rerank'],
      ['/v2/rerank', 'cohereV2Rerank'],
      ['/jina/v1/rerank', 'jinaV1Rerank'],
      ['/voyage/v1/rerank', 'voyageV1Rerank'],
      ['/v1/systemone', 'typesafeSystemOne'],
      ['/v1/decisions', 'openAiDecisions'],
      ['/alpha/search', 'alphaSearch'],
      ['/v1/alpha/search', 'alphaSearch'],
      ['/azure-api.codex/alpha/search', 'alphaSearch'],
    ];

    for (const [pathname, expectedId] of cases) {
      expect(matchDataPlaneHttpRoute('POST', pathname)?.id, pathname).toBe(expectedId);
    }

    expect(matchDataPlaneHttpRoute('GET', '/v1/chat/completions')).toBeNull();
    expect(matchDataPlaneHttpRoute('POST', '/v1/unknown')).toBeNull();
  });

  test('renders HTTP 500 in each route protocol JSON error envelope for all 19 routes', async () => {
    const boom = new Error('unexpected internal boom');

    for (const route of DATA_PLANE_HTTP_ROUTES) {
      const response = route.panicResponse(boom);
      expect(response.status, `${route.id} status`).toBe(500);
      expect(response.headers.get('content-type')).toContain('application/json');
      const body = await response.json() as Record<string, unknown>;

      if (route.id === 'anthropicMessages' || route.id === 'anthropicMessagesCountTokens') {
        expect(body).toMatchObject({
          type: 'error',
          error: {
            type: 'internal_error',
            message: 'unexpected internal boom',
            provider_specific_fields: { name: 'Error' },
          },
        });
      } else if (route.id === 'geminiGenerateContent' || route.id === 'geminiGenerateContentCountTokens') {
        expect(body).toMatchObject({
          error: {
            code: 500,
            status: 'INTERNAL',
            message: 'unexpected internal boom',
            details: expect.any(Array),
          },
        });
      } else {
        expect(body, route.id).toMatchObject({
          error: {
            type: 'internal_error',
            message: 'unexpected internal boom',
            provider_specific_fields: { name: 'Error' },
          },
        });
      }
    }
  });

  test('mountDataPlaneHttpRoutes registers all Hono paths once and leaves unknown paths 404', async () => {
    const app = new Hono<{ Variables: AuthVars }>();
    const seen: DataPlaneHttpRouteId[] = [];
    mountDataPlaneHttpRoutes(app, async (_c, route) => {
      seen.push(route.id);
      return Response.json({ id: route.id });
    });

    const chatResp = await app.request('/v1/chat/completions', { method: 'POST' });
    expect(chatResp.status).toBe(200);
    expect(await chatResp.json()).toEqual({ id: 'openaiChatCompletions' });

    const geminiGenResp = await app.request('/v1beta/models/gemini-2.5-pro:generateContent', { method: 'POST' });
    expect(geminiGenResp.status).toBe(200);
    expect(await geminiGenResp.json()).toEqual({ id: 'geminiGenerateContent' });

    const geminiCountResp = await app.request('/v1beta/models/gemini-2.5-pro:countTokens', { method: 'POST' });
    expect(geminiCountResp.status).toBe(200);
    expect(await geminiCountResp.json()).toEqual({ id: 'geminiGenerateContentCountTokens' });

    const notFoundResp = await app.request('/v1/does-not-exist', { method: 'POST' });
    expect(notFoundResp.status).toBe(404);
    expect(seen).toEqual(['openaiChatCompletions', 'geminiGenerateContent', 'geminiGenerateContentCountTokens']);
  });
});
