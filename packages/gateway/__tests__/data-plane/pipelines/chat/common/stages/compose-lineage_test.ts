import { describe, expect, test } from 'vitest';

import type { ModelCandidate } from '../../../../../../src/data-plane/models/resolution.ts';
import {
  chatOperationFacts,
  openaiChatCompletionsHttpFacts,
  type ChatBodyPipeline,
  type OpenAIChatCompletionsDelivery,
} from '../../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { openaiChatCompletionsInputProtocolError } from '../../../../../../src/data-plane/pipelines/chat/common/lib/protocol-errors.ts';
import { createAnthropicMessagesCompletenessValidator } from '../../../../../../src/data-plane/pipelines/chat/common/lib/stream-completeness.ts';
import { chatTargetPicker } from '../../../../../../src/data-plane/pipelines/chat/common/lib/target-picker.ts';
import { createChatBodyDispatchStage } from '../../../../../../src/data-plane/pipelines/chat/common/stages/dispatch-body.ts';
import { createEnterBodyStage } from '../../../../../../src/data-plane/pipelines/chat/common/stages/enter-body.ts';
import { createStreamCompletenessStage } from '../../../../../../src/data-plane/pipelines/chat/common/stages/stream-completeness.ts';
import { createPairwiseTranslateStage } from '../../../../../../src/data-plane/pipelines/chat/common/stages/translate.ts';
import {
  gatewayOperationFacts,
  type ChatTargetApi,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../../../../src/data-plane/pipelines/common/facts.ts';
import { SidecarDomain } from '../../../../../../src/data-plane/pipelines/common/lib/sidecar-codec.ts';
import {
  createGatewayServices,
  type GatewayRequestAuth,
} from '../../../../../../src/data-plane/pipelines/common/services.ts';
import { createComputeUsageStage } from '../../../../../../src/data-plane/pipelines/common/stages/compute-usage.ts';
import {
  createDispatchUpstreamStage,
  providerTargetsForOperation,
} from '../../../../../../src/data-plane/pipelines/common/stages/dispatch-upstream.ts';
import { InMemoryRepo } from '../../../../../repo/memory.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  createHostScope,
  optional,
  required,
  type Deferred,
} from '@floway-dev/pipeline';
import {
  createAnthropicMessagesUsage,
  toAnthropicMessagesUsageDelta,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import { routeOpenAIChatCompletionsViaAnthropicMessages } from '@floway-dev/translate';
import {
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamKind,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPlugin,
} from '@floway-dev/upstream';

const testAuth: GatewayRequestAuth = {
  apiKey: {
    id: 'key_lineage_test',
    userId: 1,
    name: 'lineage-test',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'tester', isAdmin: false },
};

describe('chat common stages whole-graph composition', () => {
  test('composes HTTP delivery -> enter-body -> dispatch-body -> pairwise translate -> target body -> egress with zero fake targetApi', async () => {
    const anthropicUpstreamSpace = upstreamOperationFacts<'anthropicMessages'>();
    const anthropicUpstreamPipeline = anthropicUpstreamSpace.compose('test:upstream:anthropic', {
      entry: upstreamEntrySlots<'anthropicMessages'>(),
      exit: upstreamExitSlots<'anthropicMessages'>(),
      stages: [],
      ending: anthropicUpstreamSpace.defineStage({
        name: 'stub-anthropic-provider',
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            upstream: required<ModelCandidate['upstream']>(),
            model: required<ModelCandidate['model']>(),
            payload: required<UpstreamPayload<'anthropicMessages'>>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
            usageModelKey: optional<string>(),
          },
        },
        execute: async (_facts, scope) => ({
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
              const events: readonly AnthropicMessagesStreamEventEx[] = [
                {
                  type: 'message_start',
                  message: {
                    id: 'msg_lineage',
                    type: 'message',
                    role: 'assistant',
                    model: 'claude-sonnet-4-5',
                    content: [],
                    stop_reason: null,
                    stop_details: null,
                    stop_sequence: null,
                    container: null,
                    usage: createAnthropicMessagesUsage(8, 0),
                  },
                },
                {
                  type: 'content_block_start',
                  index: 0,
                  content_block: { type: 'text', text: '', citations: null },
                },
                {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: 'hello' },
                },
                {
                  type: 'content_block_stop',
                  index: 0,
                },
                {
                  type: 'message_delta',
                  delta: { stop_reason: 'end_turn', stop_details: null, stop_sequence: null, container: null },
                  usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(8, 3)),
                },
                { type: 'message_stop' },
              ];
              for (const event of events) {
                yield { ok: true, value: event };
              }
            }),
          },
        }),
      }),
    });

    const stubPlugin = {
      kind: 'custom' as const,
      pipelines: {
        anthropicMessages: anthropicUpstreamPipeline,
      },
    } as unknown as UpstreamPlugin;
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([['custom', stubPlugin]]);

    const anthropicEgress = gatewayOperationFacts<'anthropicMessages'>().compose('test:anthropic:egress', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'anthropicMessages'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
        usage: required<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [
        createComputeUsageStage<'anthropicMessages'>({
          createStreamReader: () => event => (
            event.type === 'message_delta'
              ? {
                  billableUsage: {
                    input: 8,
                    cacheRead: 0,
                    cacheWrite: 0,
                    cacheWrite1h: 0,
                    output: event.usage.output_tokens,
                  },
                }
              : null
          ),
        }),
        createStreamCompletenessStage<'anthropicMessages'>({
          createValidator: () => createAnthropicMessagesCompletenessValidator(),
        }),
      ],
      ending: createDispatchUpstreamStage<'anthropicMessages'>(),
      targets: providerTargetsForOperation(plugins, 'anthropicMessages'),
    });

    const anthropicBody: ChatBodyPipeline<'anthropicMessages'> = chatOperationFacts('anthropicMessages').compose('test:anthropic:body', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        requestedModel: required<string>(),
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'anthropicMessages'>>(),
        targetApi: optional<ChatTargetApi>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: required<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [],
      ending: createChatBodyDispatchStage({
        name: 'dispatch:anthropic',
        sourceOp: 'anthropicMessages',
        pickTarget: () => 'anthropicMessages',
      }),
      targets: {
        native: anthropicEgress,
      },
    });

    const chatSpace = chatOperationFacts('openaiChatCompletions');
    const translateToAnthropic = chatSpace.compose('test:chat->anthropic', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        requestedModel: required<string>(),
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [],
      ending: createPairwiseTranslateStage({
        sourceOp: 'openaiChatCompletions',
        targetOp: 'anthropicMessages',
        targetApi: 'anthropicMessages',
        translate: async (payload, candidate, scope) => {
          const trip = await routeOpenAIChatCompletionsViaAnthropicMessages(
            {
              ...payload,
              model: candidate.model.id,
              stream: true,
            },
            { sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn) },
          );
          if (trip.type === 'input-error') return trip;
          return { ...trip, target: { body: trip.target, anthropicBeta: [] } };
        },
        onInputError: openaiChatCompletionsInputProtocolError,
      }),
      targets: { target: anthropicBody },
    });

    const picker = chatTargetPicker(['openaiChatCompletions', 'anthropicMessages']);
    const chatBody: ChatBodyPipeline<'openaiChatCompletions'> = chatSpace.compose('test:chat:body', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        requestedModel: required<string>(),
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
        targetApi: optional<ChatTargetApi>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [],
      ending: createChatBodyDispatchStage({
        name: 'dispatch:chat',
        sourceOp: 'openaiChatCompletions',
        pickTarget: endpoints => picker.pick(endpoints),
      }),
      targets: {
        anthropicMessages: translateToAnthropic,
      },
    });

    const consumeDelivery = openaiChatCompletionsHttpFacts.defineStage({
      name: 'consume-delivery',
      through: {
        request: {
          needs: { delivery: required<OpenAIChatCompletionsDelivery>() },
          consumes: ['delivery'],
        },
      },
      execute: async (facts, scope) => {
        const { delivery: _d, ...rest } = facts;
        return await scope.next(rest);
      },
    });

    // `asEntry` validates whole-graph reachability and FactSpace lineage across
    // delivery space -> enter-body -> chat body -> translate -> anthropic body -> egress -> upstream.
    const entry = asEntry(openaiChatCompletionsHttpFacts.compose('test:chat:http', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        requestedModel: required<string>(),
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
        delivery: required<OpenAIChatCompletionsDelivery>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [consumeDelivery],
      ending: createEnterBodyStage({
        name: 'enter-body:openai-chat-completions',
        op: 'openaiChatCompletions',
      }),
      targets: { body: chatBody },
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => undefined });
    const services = createGatewayServices({
      auth: testAuth,
      repo: new InMemoryRepo(),
      runtimeLocation: 'TEST',
      plugins,
      serverSecret: '00'.repeat(32),
    });

    const call = host.run(
      entry,
      {
        'http.headers': [],
        requestedModel: 'claude-sonnet-4-5',
        candidate: {
          upstream: stubUpstreamSnapshot({ id: 'up_anth', kind: 'custom' }),
          model: stubUpstreamModel({
            id: 'claude-sonnet-4-5',
            upstreamModelId: 'claude-sonnet-4-5',
            endpoints: { anthropicMessages: {} },
          }),
        },
        payload: {
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
        },
        delivery: { stream: true, includeUsageChunk: false },
      },
      { services },
    );
    const out = await call;

    expect(out.selectedCandidate?.targetApi).toBe('anthropicMessages');
    expect(out.outcome.kind).toBe('stream');
    if (out.outcome.kind === 'stream') {
      const texts: string[] = [];
      for await (const item of host.read(out.outcome.stream)) {
        expect(item.ok).toBe(true);
        if (item.ok && 'choices' in item.value && item.value.choices[0]?.delta?.content) {
          texts.push(item.value.choices[0].delta.content);
        }
      }
      expect(texts.join('')).toBe('hello');
    }
    const usage = out.usage !== undefined ? await host.read(out.usage) : [];
    expect(usage).toHaveLength(1);
    expect(usage[0]?.billableUsage).toEqual({
      input: 8,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 3,
    });
    host.discard(call);
    host.close();
  });
});
