import * as hono from 'hono';
import * as honoClient from 'hono/client';
import * as zod from 'zod';

import * as gatewayDataPlanePipelineStages from '@floway-dev/gateway-data-plane/pipeline-stages';
import {
  createHostImport,
  freezeHostModules,
  type HostImportFn,
  type HostServerModuleSpecifier,
} from '@floway-dev/gateway-plugins-shared';
import * as gatewayRepo from '@floway-dev/gateway-repo';
import * as gatewayRuntime from '@floway-dev/gateway-runtime';
import * as http from '@floway-dev/http';
import * as jsonShared from '@floway-dev/json-shared';
import * as pipeline from '@floway-dev/pipeline';
import * as platform from '@floway-dev/platform';
import * as pluginContracts from '@floway-dev/plugin-contracts';
import * as pricing from '@floway-dev/pricing';
import * as contextBands from '@floway-dev/pricing/context-bands';
import * as protocolsAnthropicMessages from '@floway-dev/protocols/anthropic-messages';
import * as protocolsCommon from '@floway-dev/protocols/common';
import * as protocolsDecision from '@floway-dev/protocols/decision';
import * as protocolsGeminiGenerateContent from '@floway-dev/protocols/gemini-generate-content';
import * as protocolsOpenaiAlphaSearch from '@floway-dev/protocols/openai-alpha-search';
import * as protocolsOpenaiAudio from '@floway-dev/protocols/openai-audio';
import * as protocolsOpenaiChatCompletions from '@floway-dev/protocols/openai-chat-completions';
import * as protocolsOpenaiCompletions from '@floway-dev/protocols/openai-completions';
import * as protocolsOpenaiEmbeddings from '@floway-dev/protocols/openai-embeddings';
import * as protocolsOpenaiImages from '@floway-dev/protocols/openai-images';
import * as protocolsOpenaiResponses from '@floway-dev/protocols/openai-responses';
import * as protocolsRerank from '@floway-dev/protocols/rerank';
import * as translate from '@floway-dev/translate';
import * as translateDecision from '@floway-dev/translate/decision';
import * as translateImages from '@floway-dev/translate/images';
import * as translateLowering from '@floway-dev/translate/lowering';
import * as translateRerank from '@floway-dev/translate/rerank';
import * as upstream from '@floway-dev/upstream';
import * as upstreamClientProfiles from '@floway-dev/upstream/client-profiles';
import * as upstreamControlPlane from '@floway-dev/upstream-control-plane';
import * as upstreamShared from '@floway-dev/upstream-shared';

const HOST_SERVER_MODULES = freezeHostModules<HostServerModuleSpecifier>({
  '@floway-dev/gateway-data-plane/pipeline-stages': gatewayDataPlanePipelineStages,
  '@floway-dev/gateway-repo': gatewayRepo,
  '@floway-dev/gateway-runtime': gatewayRuntime,
  '@floway-dev/http': http,
  '@floway-dev/json-shared': jsonShared,
  '@floway-dev/pipeline': pipeline,
  '@floway-dev/platform': platform,
  '@floway-dev/plugin-contracts': pluginContracts,
  '@floway-dev/pricing': pricing,
  '@floway-dev/pricing/context-bands': contextBands,
  '@floway-dev/protocols/anthropic-messages': protocolsAnthropicMessages,
  '@floway-dev/protocols/common': protocolsCommon,
  '@floway-dev/protocols/decision': protocolsDecision,
  '@floway-dev/protocols/gemini-generate-content': protocolsGeminiGenerateContent,
  '@floway-dev/protocols/openai-alpha-search': protocolsOpenaiAlphaSearch,
  '@floway-dev/protocols/openai-audio': protocolsOpenaiAudio,
  '@floway-dev/protocols/openai-chat-completions': protocolsOpenaiChatCompletions,
  '@floway-dev/protocols/openai-completions': protocolsOpenaiCompletions,
  '@floway-dev/protocols/openai-embeddings': protocolsOpenaiEmbeddings,
  '@floway-dev/protocols/openai-images': protocolsOpenaiImages,
  '@floway-dev/protocols/openai-responses': protocolsOpenaiResponses,
  '@floway-dev/protocols/rerank': protocolsRerank,
  '@floway-dev/translate': translate,
  '@floway-dev/translate/decision': translateDecision,
  '@floway-dev/translate/images': translateImages,
  '@floway-dev/translate/lowering': translateLowering,
  '@floway-dev/translate/rerank': translateRerank,
  '@floway-dev/upstream': upstream,
  '@floway-dev/upstream/client-profiles': upstreamClientProfiles,
  '@floway-dev/upstream-control-plane': upstreamControlPlane,
  '@floway-dev/upstream-shared': upstreamShared,
  hono,
  'hono/client': honoClient,
  zod,
});

export const HOST_SERVER_IMPORT: HostImportFn = createHostImport(HOST_SERVER_MODULES);
