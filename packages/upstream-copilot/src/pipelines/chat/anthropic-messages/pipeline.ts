import { createAnthropicMessagesCompressImagesStage } from './stages/compress-images.ts';
import { rewriteContextWindowErrorStage } from './stages/rewrite-context-window-error.ts';
import { shapeAnthropicMessagesCountTokensStage } from './stages/shape-count-tokens.ts';
import { shapeAnthropicMessagesStage } from './stages/shape-messages.ts';
import { copilotOperationFacts } from '../../common/facts.ts';
import { copilotBaseHeadersStage } from '../../common/stages/base-headers.ts';
import { createCopilotShapedDialStage } from '../../common/stages/dial.ts';
import {
  encodeJsonBody,
  headersForAnthropicMessagesCall,
  httpTerminal,
  upstreamEntrySlots,
  upstreamExitSlots,
  type UpstreamPipeline,
} from '@floway-dev/upstream';

const dialAnthropicMessagesStage = createCopilotShapedDialStage<'anthropicMessages'>({
  name: 'copilot:anthropic-messages:dial',
  op: 'anthropicMessages',
  prepare: facts => {
    const { model: _ignored, ...wireBody } = facts.payload.body;
    return {
      ok: true,
      value: {
        path: '/v1/messages',
        headers: headersForAnthropicMessagesCall(facts['http.headers'], facts.payload.anthropicBeta),
        contentType: 'application/json',
        body: encodeJsonBody({ ...wireBody, stream: true, model: facts['copilot.rawModelId'] }),
        usageModelKey: facts['copilot.rawModelId'],
      },
    };
  },
});

const dialAnthropicMessagesCountTokensStage = createCopilotShapedDialStage<'anthropicMessagesCountTokens'>({
  name: 'copilot:anthropic-messages-count-tokens:dial',
  op: 'anthropicMessagesCountTokens',
  prepare: facts => {
    const { model: _ignored, ...wireBody } = facts.payload.body;
    return {
      ok: true,
      value: {
        path: '/v1/messages/count_tokens',
        headers: headersForAnthropicMessagesCall(facts['http.headers'], facts.payload.anthropicBeta),
        contentType: 'application/json',
        body: encodeJsonBody({ ...wireBody, model: facts['copilot.rawModelId'] }),
      },
    };
  },
});

export const copilotAnthropicMessagesPipeline: UpstreamPipeline<'anthropicMessages'> =
  copilotOperationFacts<'anthropicMessages'>().compose('copilot:anthropic-messages', {
    entry: upstreamEntrySlots<'anthropicMessages'>(),
    exit: upstreamExitSlots<'anthropicMessages'>(),
    stages: [
      copilotBaseHeadersStage,
      rewriteContextWindowErrorStage,
      shapeAnthropicMessagesStage,
      createAnthropicMessagesCompressImagesStage<'anthropicMessages'>(),
      dialAnthropicMessagesStage,
    ],
    ending: httpTerminal,
  });

export const copilotAnthropicMessagesCountTokensPipeline: UpstreamPipeline<'anthropicMessagesCountTokens'> =
  copilotOperationFacts<'anthropicMessagesCountTokens'>().compose('copilot:anthropic-messages-count-tokens', {
    entry: upstreamEntrySlots<'anthropicMessagesCountTokens'>(),
    exit: upstreamExitSlots<'anthropicMessagesCountTokens'>(),
    stages: [
      copilotBaseHeadersStage,
      shapeAnthropicMessagesCountTokensStage,
      createAnthropicMessagesCompressImagesStage<'anthropicMessagesCountTokens'>('copilot:anthropic-messages-count-tokens:compress-images'),
      dialAnthropicMessagesCountTokensStage,
    ],
    ending: httpTerminal,
  });
