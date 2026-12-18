// Exhaustive server-side host module registry injected into compiled plugins
// via the B2-factory contract (`export default (__flowayImport) => ...`).
//
// Architectural principle: plugins ALWAYS adapt to the host; the host may
// freely break plugin compatibility at any time without backwards-compatibility
// shims. Every module namespace is shallow-frozen so a plugin cannot mutate
// host module exports across plugin or gateway boundaries.

import * as hono from 'hono';
import * as honoClient from 'hono/client';
import * as zod from 'zod';

import {
  createHostImport,
  type HostImportFn,
  type HostServerModuleSpecifier,
} from '@floway-dev/gateway-plugins-shared';
import * as gatewayRepo from '@floway-dev/gateway-repo';
import * as gatewayRuntime from '@floway-dev/gateway-runtime';
import * as http from '@floway-dev/http';
import * as jsonShared from '@floway-dev/json-shared';
import * as pipeline from '@floway-dev/pipeline';
import * as platform from '@floway-dev/platform';
import * as pricing from '@floway-dev/pricing';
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
import * as upstreamControlPlane from '@floway-dev/upstream-control-plane';
import * as upstreamShared from '@floway-dev/upstream-shared';

const freezeModule = (mod: Record<string, unknown>): Readonly<Record<string, unknown>> =>
  Object.freeze({ ...mod });

export const HOST_SERVER_MODULES: Readonly<
  Record<HostServerModuleSpecifier, Readonly<Record<string, unknown>>>
> = Object.freeze({
  '@floway-dev/gateway-repo': freezeModule(gatewayRepo),
  '@floway-dev/gateway-runtime': freezeModule(gatewayRuntime),
  '@floway-dev/http': freezeModule(http),
  '@floway-dev/json-shared': freezeModule(jsonShared),
  '@floway-dev/pipeline': freezeModule(pipeline),
  '@floway-dev/platform': freezeModule(platform),
  '@floway-dev/pricing': freezeModule(pricing),
  '@floway-dev/protocols/anthropic-messages': freezeModule(protocolsAnthropicMessages),
  '@floway-dev/protocols/common': freezeModule(protocolsCommon),
  '@floway-dev/protocols/decision': freezeModule(protocolsDecision),
  '@floway-dev/protocols/gemini-generate-content': freezeModule(protocolsGeminiGenerateContent),
  '@floway-dev/protocols/openai-alpha-search': freezeModule(protocolsOpenaiAlphaSearch),
  '@floway-dev/protocols/openai-audio': freezeModule(protocolsOpenaiAudio),
  '@floway-dev/protocols/openai-chat-completions': freezeModule(protocolsOpenaiChatCompletions),
  '@floway-dev/protocols/openai-completions': freezeModule(protocolsOpenaiCompletions),
  '@floway-dev/protocols/openai-embeddings': freezeModule(protocolsOpenaiEmbeddings),
  '@floway-dev/protocols/openai-images': freezeModule(protocolsOpenaiImages),
  '@floway-dev/protocols/openai-responses': freezeModule(protocolsOpenaiResponses),
  '@floway-dev/protocols/rerank': freezeModule(protocolsRerank),
  '@floway-dev/translate': freezeModule(translate),
  '@floway-dev/translate/decision': freezeModule(translateDecision),
  '@floway-dev/translate/images': freezeModule(translateImages),
  '@floway-dev/translate/lowering': freezeModule(translateLowering),
  '@floway-dev/translate/rerank': freezeModule(translateRerank),
  '@floway-dev/upstream': freezeModule(upstream),
  '@floway-dev/upstream-control-plane': freezeModule(upstreamControlPlane),
  '@floway-dev/upstream-shared': freezeModule(upstreamShared),
  hono: freezeModule(hono),
  'hono/client': freezeModule(honoClient),
  zod: freezeModule(zod),
});

export const createServerHostImport = (): HostImportFn => createHostImport(HOST_SERVER_MODULES);
