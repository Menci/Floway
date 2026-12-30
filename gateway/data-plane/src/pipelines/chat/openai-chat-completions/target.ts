import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createRetainOnClientDisconnectStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
} from '../../common/index.ts';
import { openaiUnsupportedUpstreamError } from '../../common/lib/openai-errors.ts';
import {
  CHAT_TARGET_REQUEST,
  isOpenAIChatCompletionsFirstOutputToken,
} from '../common/index.ts';
import { openaiChatCompletionsUsageOptions } from './lib/usage.ts';
import { normalizeOpenAIChatCompletionsUsageStage } from './stages/normalize-usage.ts';
import { shapeOpenAIChatCompletionsRequestStage } from './stages/shape-request.ts';
import { shimOpenAIChatCompletionsCustomToolStage } from './stages/shim-custom-tool.ts';
import { compose } from '@floway-dev/pipeline';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import { protocolOpSpaces } from '@floway-dev/upstream';

// OpenAI Chat Completions omits a separate stream-completeness stage because
// `[DONE]` / `expectedChoices` validation lives inside
// `decodeOpenAIChatCompletionsStream`.
export const openaiChatCompletionsTarget = compose({
  name: 'gateway:openai-chat-completions:target',
  spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
  request: CHAT_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    shimOpenAIChatCompletionsCustomToolStage,
    createRetainOnClientDisconnectStage('openaiChatCompletions'),
    createRecordMeteringStage('openaiChatCompletions', {
      operation: 'chat',
      isFirstOutputToken: isOpenAIChatCompletionsFirstOutputToken,
      isInBandError: isOpenAIChatCompletionsErrorEvent,
      usage: openaiChatCompletionsUsageOptions,
    }),
    // Final stateless gateway shaping pass (`model.options` + `candidate.rules` +
    // post-rules protocol wire normalizers); place client-policy/semantic request
    // transforms before it and keep placement comments synchronized across the four chat targets.
    shapeOpenAIChatCompletionsRequestStage,
    normalizeOpenAIChatCompletionsUsageStage,
    createDispatchUpstreamStage('openaiChatCompletions', {
      unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiChatCompletions'),
    }),
  ],
});
