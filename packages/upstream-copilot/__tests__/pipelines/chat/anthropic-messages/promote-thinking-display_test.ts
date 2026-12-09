import { test } from 'vitest';

import {
  promoteThinkingDisplayStage,
  resolveAnthropicMessagesDownstreamThinkingDisplay,
} from '../../../../src/pipelines/chat/anthropic-messages/stages/promote-thinking-display.ts';
import { okEvents, runCopilotStage } from '../../stage-harness.ts';
import type { AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals } from '@floway-dev/test-utils';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';

const makeBody = (
  thinking: AnthropicMessagesPayload['thinking'],
  model = 'claude-opus-4.7-1m-internal',
): AnthropicMessagesPayload => ({
  model,
  messages: [{ role: 'user', content: 'hi' }],
  max_tokens: 128,
  ...(thinking ? { thinking } : {}),
});

test('resolveAnthropicMessagesDownstreamThinkingDisplay exposes 4.7+ omitted by default and older Claude as summarized', () => {
  assertEquals(resolveAnthropicMessagesDownstreamThinkingDisplay(makeBody({ type: 'adaptive' })), 'omitted');
  assertEquals(resolveAnthropicMessagesDownstreamThinkingDisplay(makeBody({ type: 'adaptive' }, 'claude-opus-4-7-20260219')), 'omitted');
  assertEquals(resolveAnthropicMessagesDownstreamThinkingDisplay(makeBody({ type: 'adaptive' }, 'claude-opus-4.6')), 'summarized');
  assertEquals(resolveAnthropicMessagesDownstreamThinkingDisplay(makeBody({ type: 'adaptive' }, 'gpt-5.2')), 'summarized');
});

test('promoteThinkingDisplayStage overrides omitted but preserves full', async () => {
  const omitted = await runCopilotStage({
    op: 'anthropicMessages',
    stage: promoteThinkingDisplayStage,
    payload: { body: makeBody({ type: 'adaptive', display: 'omitted' }), anthropicBeta: [] },
    model: stubUpstreamModel({ id: 'claude-opus-4.7-1m-internal' }),
  });
  const full = await runCopilotStage({
    op: 'anthropicMessages',
    stage: promoteThinkingDisplayStage,
    payload: { body: makeBody({ type: 'adaptive', display: 'full' }), anthropicBeta: [] },
    model: stubUpstreamModel({ id: 'claude-opus-4.7-1m-internal' }),
  });

  const omittedThinking = omitted.forwardedPayload.body.thinking;
  const fullThinking = full.forwardedPayload.body.thinking;
  assertEquals(omittedThinking !== undefined && 'display' in omittedThinking ? omittedThinking.display : undefined, 'summarized');
  assertEquals(fullThinking !== undefined && 'display' in fullThinking ? fullThinking.display : undefined, 'full');
});

test('promoteThinkingDisplayStage simulates omitted display on protocol events', async () => {
  const sourceEvents: AnthropicMessagesStreamEventEx[] = [
    {
      type: 'content_block_start',
      index: 0,
      content_block: { signature: '', type: 'thinking', thinking: 'summary prefix' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'summary body' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'sig_unchanged' },
    },
    {
      type: 'content_block_stop',
      index: 0,
    },
  ];

  const { events } = await runCopilotStage({
    op: 'anthropicMessages',
    stage: promoteThinkingDisplayStage,
    payload: { body: makeBody({ type: 'adaptive' }), anthropicBeta: [] },
    model: stubUpstreamModel({ id: 'claude-opus-4.7-1m-internal' }),
    streamEvents: okEvents(sourceEvents),
  });

  assertEquals(events, okEvents<AnthropicMessagesStreamEventEx>([
    {
      type: 'content_block_start',
      index: 0,
      content_block: { signature: '', type: 'thinking', thinking: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'sig_unchanged' },
    },
    {
      type: 'content_block_stop',
      index: 0,
    },
  ]));
});
