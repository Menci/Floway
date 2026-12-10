import { describe, expect, test } from 'vitest';

import { CONTEXT_1M_BETA } from '../../../../../src/model-selection.ts';
import {
  copilotAnthropicMessagesCountTokensSelectVariantStage,
  copilotAnthropicMessagesSelectVariantStage,
} from '../../../../../src/pipelines/chat/anthropic-messages/stages/select-variant.ts';
import { compose, defineTerminal, required } from '@floway-dev/pipeline';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  upstreamBaseSpace,
  type UpstreamModel,
} from '@floway-dev/upstream';

describe('Copilot Anthropic Messages select-variant stages', () => {
  test('selects fast variant on messages and 1M variant on count_tokens', async () => {
    expect(copilotAnthropicMessagesSelectVariantStage.name).toBe('copilot:anthropic-messages:select-variant');
    expect(copilotAnthropicMessagesCountTokensSelectVariantStage.name).toBe('copilot:anthropic-messages-count-tokens:select-variant');

    const model = stubUpstreamModel({
      id: 'claude-opus-4-7',
      upstreamModelId: 'claude-opus-4-7',
      upstreamData: {
        rawModels: [
          { id: 'claude-opus-4.7', supported_endpoints: ['/v1/messages'], capabilities: { limits: { max_context_window_tokens: 200_000 } } },
          { id: 'claude-opus-4.7-1m', supported_endpoints: ['/v1/messages'], capabilities: { limits: { max_context_window_tokens: 1_000_000 } } },
          { id: 'claude-opus-4.7-fast', supported_endpoints: ['/v1/messages'] },
        ],
      },
    });

    let messagesDownstreamModelId: string | undefined;
    const messagesPipeline = compose({
      name: 'test:copilot-anthropic-messages-select-variant',
      spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: {},
      stages: [
        copilotAnthropicMessagesSelectVariantStage,
        defineTerminal({
          name: 'test:capture',
          request: { model: required<UpstreamModel>() },
          response: {},
          execute: async req => {
            messagesDownstreamModelId = req.model.upstreamModelId;
            return {};
          },
        }),
      ],
    });
    await runPipeline(
      messagesPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        payload: { max_tokens: 16, messages: [], speed: 'fast' },
        anthropicBeta: [],
      },
      stubUpstreamServices(),
    );
    expect(messagesDownstreamModelId).toBe('claude-opus-4.7-fast');

    let countDownstreamModelId: string | undefined;
    const countTokensPipeline = compose({
      name: 'test:copilot-anthropic-count-tokens-select-variant',
      spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessagesCountTokens],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: {},
      stages: [
        copilotAnthropicMessagesCountTokensSelectVariantStage,
        defineTerminal({
          name: 'test:capture',
          request: { model: required<UpstreamModel>() },
          response: {},
          execute: async req => {
            countDownstreamModelId = req.model.upstreamModelId;
            return {};
          },
        }),
      ],
    });
    await runPipeline(
      countTokensPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        payload: { max_tokens: 16, messages: [] },
        anthropicBeta: [CONTEXT_1M_BETA],
      },
      stubUpstreamServices(),
    );
    expect(countDownstreamModelId).toBe('claude-opus-4.7-1m');
  });
});
