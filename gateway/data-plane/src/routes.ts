import type { Hono } from 'hono';

import { createDataPlaneAuthMiddleware, servePipelineHttp } from './hosts/http.ts';
import { servePipelineWebSocket } from './hosts/websocket.ts';
import { isGeminiClient, serveGeminiModelInfo, serveModels } from './models/http.ts';
import type { DataPlaneWithUpstreamKind, HostErrorRenderer } from './pipelines/common/index.ts';
import { renderGeminiHostError } from './pipelines/common/lib/gemini-errors.ts';
import { renderOpenAIHostError } from './pipelines/common/lib/openai-errors.ts';
import {
  getCompiledHttpRoute,
  getCompiledWebSocketPipeline,
  getHttpRouteHostErrorRenderer,
} from './pipelines/compiled.ts';
import { PUBLIC_DATA_PLANE_ROUTES, type PublicDataPlaneRoute } from '@floway-dev/gateway-contracts';
import type { DataPlanePipelineRouteKey } from '@floway-dev/gateway-plugins-shared';
import {
  gatewayRuntimeBindingsFromContext,
  type AuthedContext,
  type AuthVars,
  type GatewayRuntimeBindings,
} from '@floway-dev/gateway-runtime';

const geminiGenerateContentHostError = renderGeminiHostError(() => 500);

export type DataPlaneWithPluginLease = <T>(
  requirements: Readonly<Record<string, readonly string[]>>,
  bindings: Pick<GatewayRuntimeBindings, 'repo' | 'fileStore'>,
  fn: () => Promise<T>,
) => Promise<T>;

export interface MountDataPlaneOptions {
  readonly withPluginLease?: DataPlaneWithPluginLease;
}

export const mountDataPlane = (
  app: Hono<{ Variables: AuthVars }>,
  options?: MountDataPlaneOptions,
) => {
  const withPluginLease = options?.withPluginLease;
  const withUpstreamKind: DataPlaneWithUpstreamKind | undefined = withPluginLease === undefined
    ? undefined
    : (kind, bindings, fn) => withPluginLease({ upstreams: [kind] }, bindings, fn);
  const wrapModelsCatalog = (
    handler: (c: AuthedContext) => Promise<Response>,
  ): ((c: AuthedContext) => Promise<Response>) => withPluginLease === undefined
    ? handler
    : c => withPluginLease(
      { modelsCatalog: ['*'] },
      gatewayRuntimeBindingsFromContext(c),
      () => handler(c),
    );

  const mountRoute = (
    route: PublicDataPlaneRoute,
    resolveRenderHostError: (c: AuthedContext) => HostErrorRenderer,
    handler: (c: AuthedContext) => Response | Promise<Response>,
  ) => {
    const auth = createDataPlaneAuthMiddleware(resolveRenderHostError);
    for (const path of route.paths) app.on(route.method, path, auth, handler);
  };

  // Resolve routes per request (after `withPluginLease` activates any lazy
  // plugins) so mounting stays lazy and exact-dependency per-route caches
  // reflect registry updates automatically.
  const mountPipelineHttp = (
    route: PublicDataPlaneRoute,
    routeKey: DataPlanePipelineRouteKey,
  ) => {
    const resolveRenderHostError = () => getHttpRouteHostErrorRenderer(routeKey);
    mountRoute(route, resolveRenderHostError, c => {
      const serve = () => {
        const compiledRoute = getCompiledHttpRoute(routeKey, {
          dynamicUpstreamDispatch: withUpstreamKind !== undefined,
        });
        return servePipelineHttp(
          c,
          withUpstreamKind === undefined ? compiledRoute : { ...compiledRoute, withUpstreamKind },
        );
      };
      if (withPluginLease === undefined) {
        return serve();
      }
      return withPluginLease(
        { pipelineStages: [routeKey] },
        gatewayRuntimeBindingsFromContext(c),
        serve,
      );
    });
  };

  const openaiHostError = () => renderOpenAIHostError;
  const modelsHostError = (c: AuthedContext): HostErrorRenderer =>
    isGeminiClient(c.req.raw.headers) ? geminiGenerateContentHostError : renderOpenAIHostError;

  const openaiResponsesWebSocketHandler = (c: AuthedContext) => servePipelineWebSocket(c, {
    entry: getCompiledWebSocketPipeline(),
    ...(withUpstreamKind !== undefined ? { withUpstreamKind } : {}),
  });

  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.alphaSearch, 'alphaSearch');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiChatCompletions, 'openaiChatCompletions');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiResponses, 'openaiResponses');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesCompact, 'openaiResponsesCompact');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesInputTokens, 'openaiResponsesInputTokens');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.anthropicMessages, 'anthropicMessages');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.anthropicMessagesCountTokens, 'anthropicMessagesCountTokens');
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesWebSocket, openaiHostError, openaiResponsesWebSocketHandler);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction, 'geminiGenerateContent');

  // Codex model-provider compatibility namespace. Codex appends `models`,
  // `responses`, `responses/compact`, `images/generations`, `images/edits`,
  // and `search` to this base; the `azure-api.` marker retains remote
  // compaction while provider-scoped command auth reads the Floway token.
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/models.rs#L31-L43
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/responses.rs#L100-L102
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/compact.rs#L31-L57
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/images.rs#L33-L70
  // https://github.com/openai/codex/blob/2e1607ee2fa8099a233df7437adee5f16a741905/codex-rs/codex-api/src/endpoint/search.rs#L31-L47
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/provider.rs#L106-L126
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/core/src/client.rs#L890-L906
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/models-manager/src/manager.rs#L394-L415
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/model-provider/src/auth.rs#L166-L196
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexAlphaSearch, 'alphaSearch');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponses, 'openaiResponses');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesCompact, 'openaiResponsesCompact');
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesWebSocket, openaiHostError, openaiResponsesWebSocketHandler);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesGenerations, 'openaiImagesGenerations');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesEdits, 'openaiImagesEdits');
  const modelsHandler = wrapModelsCatalog(serveModels);
  const geminiModelInfoHandler = wrapModelsCatalog(serveGeminiModelInfo);

  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexModels, openaiHostError, modelsHandler);

  mountRoute(PUBLIC_DATA_PLANE_ROUTES.models, modelsHostError, modelsHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.geminiModel, () => geminiGenerateContentHostError, geminiModelInfoHandler);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiEmbeddings, 'openaiEmbeddings');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiCompletions, 'openaiCompletions');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiImagesGenerations, 'openaiImagesGenerations');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiImagesEdits, 'openaiImagesEdits');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiAudioSpeech, 'openaiAudioSpeech');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiAudioTranscriptions, 'openaiAudioTranscriptions');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.cohereV1Rerank, 'cohereV1Rerank');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.cohereV2Rerank, 'cohereV2Rerank');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.jinaV1Rerank, 'jinaV1Rerank');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.voyageV1Rerank, 'voyageV1Rerank');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.typesafeSystemOne, 'typesafeSystemOne');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openAiDecisions, 'openAiDecisions');
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.geminiDecisions, 'geminiDecisions');
};
