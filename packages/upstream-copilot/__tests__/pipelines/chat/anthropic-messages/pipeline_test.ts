import { expect, test } from 'vitest';

import { CLAUDE_AGENT_USER_AGENT, clearInProcessCopilotTokenCache } from '../../../../src/auth.ts';
import { copilotUpstreamPlugin } from '../../../../src/index.ts';
import { parseUserIdMetadata } from '../../../../src/pipelines/chat/anthropic-messages/lib/claude-metadata.ts';
import { compressAnthropicInlineImages } from '../../../../src/pipelines/chat/anthropic-messages/lib/image-caps.ts';
import { resolveAnthropicMessagesDownstreamThinkingDisplay } from '../../../../src/pipelines/chat/anthropic-messages/lib/thinking-display.ts';
import { copilotAnthropicMessagesCountTokensPipeline } from '../../../../src/pipelines/chat/anthropic-messages/pipeline.ts';
import { createAnthropicMessagesCompressImagesStage } from '../../../../src/pipelines/chat/anthropic-messages/stages/compress-images.ts';
import { rewriteContextWindowErrorStage } from '../../../../src/pipelines/chat/anthropic-messages/stages/rewrite-context-window-error.ts';
import { shapeAnthropicMessagesStage } from '../../../../src/pipelines/chat/anthropic-messages/stages/shape-messages.ts';
import { copilotOperationFacts } from '../../../../src/pipelines/common/facts.ts';
import { copilotBaseHeadersStage } from '../../../../src/pipelines/common/stages/base-headers.ts';
import { getHeader, hasHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, required, type Entry } from '@floway-dev/pipeline';
import type { ImageDimensions, ImageProcessor } from '@floway-dev/platform';
import type {
  AnthropicMessagesImageBlock,
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
  AnthropicMessagesToolResultBlock,
} from '@floway-dev/protocols/anthropic-messages';
import { encodeBase64 } from '@floway-dev/protocols/common';
import {
  assert,
  assertEquals,
  collectManagedStream,
  createTestHostScope,
  jsonResponse,
  PIPELINE_CANARY_KEY,
  sseResponse,
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  stubUpstreamSnapshot,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
} from '@floway-dev/test-utils';
import {
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type AnthropicMessagesRequestPayload,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPipeline,
  type UpstreamRequestEntry,
  type UpstreamResponseExit,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const entryForUpstreamPipeline = <Op extends UpstreamOperation>(
  op: Op,
  pipeline: UpstreamPipeline<Op>,
): Entry<UpstreamRequestEntry<Op>, UpstreamResponseExit<Op>, UpstreamServices> => {
  const space = upstreamOperationFacts<Op>();
  const dispatch = space.defineStage({
    name: `test:dispatch:${op}`,
    request: { needs: upstreamEntrySlots<Op>() },
    into: {
      target: {
        request: {},
        response: { needs: upstreamExitSlots<Op>() },
      },
    },
    execute: async (facts, scope) => await scope.into.target(facts),
  });
  return asEntry(space.compose(`test:entry:${op}`, {
    entry: upstreamEntrySlots<Op>(),
    exit: upstreamExitSlots<Op>(),
    stages: [],
    ending: dispatch,
    targets: { target: pipeline },
  }));
};

const COMPACT_LAST_MESSAGE_TEXT =
  'Your task is to create a detailed summary of the conversation so far.\n\n' +
  'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n' +
  'Pending Tasks:\n- finish refactor\n\nCurrent Work:\n- reviewing diff';

const claudeModel = (id = 'claude-test', rawIds: string[] = [id]): UpstreamModel => stubUpstreamModel({
  id,
  upstreamModelId: id,
  endpoints: { anthropicMessages: {} },
  upstreamData: { rawModels: rawIds.map(rawId => ({ id: rawId, supported_endpoints: ['/v1/messages'] })) },
});

interface CapturedBoundaryCall {
  readonly headers: HttpHeaders;
  readonly payload: AnthropicMessagesRequestPayload;
  readonly rawModelId: string;
}

const runAnthropicStages = async (options: {
  readonly payload: AnthropicMessagesRequestPayload;
  readonly model?: UpstreamModel;
  readonly imageProcessor?: ImageProcessor;
  readonly outcome?: () => UpstreamOutcome<'anthropicMessages'>;
  readonly streamEvents?: readonly AnthropicMessagesStreamEventEx[];
}) => {
  const space = withCanarySpace(copilotOperationFacts<'anthropicMessages'>());
  let captured: CapturedBoundaryCall | undefined;

  const terminal = space.defineStage({
    name: 'test-anthropic-terminal',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        payload: required<AnthropicMessagesRequestPayload>(),
        'copilot.rawModelId': required<string>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
        [PIPELINE_CANARY_KEY]: required<unknown>(),
      },
    },
    execute: async (facts, scope) => {
      captured = {
        headers: facts['http.headers'],
        payload: facts.payload,
        rawModelId: facts['copilot.rawModelId'],
      };
      const outcome: UpstreamOutcome<'anthropicMessages'> = options.outcome
        ? options.outcome()
        : {
            kind: 'stream',
            stream: scope.createStream(async function* () {
              for (const event of options.streamEvents ?? []) {
                yield { ok: true, value: event };
              }
            }),
          };
      return withCanaryResponse({ http: null, outcome }, 'anthropic-canary');
    },
  });

  const pipeline = space.compose('test:anthropic-messages', {
    entry: upstreamEntrySlots<'anthropicMessages'>(),
    exit: withCanaryExit({
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    }),
    stages: [
      copilotBaseHeadersStage,
      rewriteContextWindowErrorStage,
      shapeAnthropicMessagesStage,
      createAnthropicMessagesCompressImagesStage<'anthropicMessages'>(),
    ],
    ending: terminal,
  });

  const testHost = createTestHostScope();
  const call = testHost.host.run(
    asEntry(pipeline),
    {
      'http.headers': [['x-client-leaked', 'must-strip']],
      upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
      model: options.model ?? claudeModel(),
      payload: options.payload,
    },
    {
      services: stubUpstreamServices(
        options.imageProcessor === undefined ? {} : { imageProcessor: options.imageProcessor },
      ),
    },
  );

  const result = await call;
  let items: readonly AnthropicMessagesStreamEventEx[] = [];
  if (result.outcome.kind === 'stream') {
    const collected = await collectManagedStream(testHost.host, result.outcome.stream);
    items = collected.items;
  }
  testHost.host.discard(call);
  testHost.host.close();
  await testHost.settle();

  return { captured, result, items, errors: testHost.errors };
};

test('compact headers run before Claude agent overrides and wire-shape x-initiator derivation', async () => {
  const plainCompact = await runAnthropicStages({
    payload: {
      body: {
        model: 'claude-test',
        max_tokens: 10,
        messages: [{ role: 'user', content: COMPACT_LAST_MESSAGE_TEXT }],
      },
      anthropicBeta: [],
    },
  });
  assertEquals(plainCompact.result[PIPELINE_CANARY_KEY], 'anthropic-canary');
  assertEquals(hasHeader(plainCompact.captured!.headers, 'x-client-leaked'), false);
  assertEquals(getHeader(plainCompact.captured!.headers, 'x-initiator'), 'user');
  assertEquals(getHeader(plainCompact.captured!.headers, 'x-interaction-type'), 'conversation-compaction');

  const autoContinue = await runAnthropicStages({
    payload: {
      body: {
        model: 'claude-test',
        max_tokens: 10,
        messages: [{
          role: 'user',
          content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nNext step.',
        }],
      },
      anthropicBeta: [],
    },
  });
  assertEquals(getHeader(autoContinue.captured!.headers, 'x-initiator'), 'user');
  assertEquals(getHeader(autoContinue.captured!.headers, 'x-interaction-type'), 'conversation-agent');

  const sdkCompact = await runAnthropicStages({
    payload: {
      body: {
        model: 'claude-test',
        max_tokens: 10,
        metadata: { user_id: JSON.stringify({ device_id: 'dev-1', session_id: 'sess-1' }) },
        messages: [{ role: 'user', content: COMPACT_LAST_MESSAGE_TEXT }],
      },
      anthropicBeta: [],
    },
  });
  assertEquals(getHeader(sdkCompact.captured!.headers, 'x-initiator'), 'user');
  assertEquals(getHeader(sdkCompact.captured!.headers, 'x-interaction-type'), 'messages-proxy');
  assertEquals(getHeader(sdkCompact.captured!.headers, 'openai-intent'), 'messages-proxy');
  assertEquals(getHeader(sdkCompact.captured!.headers, 'user-agent'), CLAUDE_AGENT_USER_AGENT);
  assertEquals(hasHeader(sdkCompact.captured!.headers, 'copilot-integration-id'), false);
  assertEquals(getHeader(sdkCompact.captured!.headers, 'x-interaction-id'), 'abe633f3-a47a-4758-974e-abe9160daf36');

  const systemCompact = await runAnthropicStages({
    payload: {
      body: {
        model: 'claude-test',
        max_tokens: 10,
        system: 'You are a helpful AI assistant tasked with summarizing conversations.',
        messages: [{ role: 'user', content: 'go ahead' }],
      },
      anthropicBeta: [],
    },
  });
  assertEquals(getHeader(systemCompact.captured!.headers, 'x-initiator'), 'user');
  assertEquals(getHeader(systemCompact.captured!.headers, 'x-interaction-type'), 'conversation-compaction');

  const toolResultCompact = await runAnthropicStages({
    payload: {
      body: {
        model: 'claude-test',
        max_tokens: 10,
        system: 'You are a helpful AI assistant tasked with summarizing conversations.',
        messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] }],
      },
      anthropicBeta: [],
    },
  });
  assertEquals(getHeader(toolResultCompact.captured!.headers, 'x-initiator'), 'agent');
  assertEquals(getHeader(toolResultCompact.captured!.headers, 'x-interaction-type'), 'conversation-compaction');

  const ordinary = await runAnthropicStages({
    payload: {
      body: {
        model: 'claude-test',
        max_tokens: 10,
        messages: [{ role: 'user', content: 'hello world' }],
      },
      anthropicBeta: [],
    },
  });
  assertEquals(getHeader(ordinary.captured!.headers, 'x-initiator'), 'user');
  assertEquals(getHeader(ordinary.captured!.headers, 'x-interaction-type'), 'conversation-agent');
});

test('Claude agent headers are skipped on claude-opus-4-8 and when session_id is missing; session-only still sets x-interaction-id', async () => {
  const opus48 = await runAnthropicStages({
    model: claudeModel('claude-opus-4-8'),
    payload: {
      body: {
        model: 'claude-opus-4-8',
        max_tokens: 10,
        metadata: { user_id: JSON.stringify({ device_id: 'dev-1', session_id: 'sess-1' }) },
        messages: [{ role: 'user', content: 'hi' }],
      },
      anthropicBeta: [],
    },
  });
  assertEquals(getHeader(opus48.captured!.headers, 'copilot-integration-id'), 'vscode-chat');
  assertEquals(getHeader(opus48.captured!.headers, 'x-interaction-type'), 'conversation-agent');
  assertEquals(getHeader(opus48.captured!.headers, 'x-interaction-id'), 'abe633f3-a47a-4758-974e-abe9160daf36');

  const sessionOnly = await runAnthropicStages({
    payload: {
      body: {
        model: 'claude-test',
        max_tokens: 10,
        metadata: { user_id: JSON.stringify({ session_id: 'sess-alone' }) },
        messages: [{ role: 'user', content: 'hi' }],
      },
      anthropicBeta: [],
    },
  });
  assertEquals(getHeader(sessionOnly.captured!.headers, 'copilot-integration-id'), 'vscode-chat');
  assertEquals(getHeader(sessionOnly.captured!.headers, 'x-interaction-id'), '19be0c9e-9a65-43eb-be80-efb2770d4510');
});

test('parseUserIdMetadata handles legacy textual and JSON formats', () => {
  assertEquals(parseUserIdMetadata('user_acct-abc_account__session_sess-xyz'), {
    safetyIdentifier: 'acct-abc',
    sessionId: 'sess-xyz',
  });
  assertEquals(parseUserIdMetadata(JSON.stringify({ account_uuid: 'acct-2', session_id: 'sess-3' })), {
    safetyIdentifier: 'acct-2',
    sessionId: 'sess-3',
  });
});

test('ports top-level cache_control, strips scope/ttl extensions and eager_input_streaming without mutating input facts', async () => {
  const inputBody = {
    model: 'claude-test',
    max_tokens: 10,
    speed: 'standard' as const,
    cache_control: { type: 'ephemeral' as const, ttl: '1h', scope: 'session' },
    system: [
      { type: 'text' as const, text: 'sys', cache_control: { type: 'ephemeral' as const, ttl: '1h', scope: 'system' } as { type: 'ephemeral' } },
    ],
    tools: [
      {
        name: 't',
        input_schema: { type: 'object' as const },
        eager_input_streaming: true,
        cache_control: { type: 'ephemeral' as const, ttl: '1h' } as { type: 'ephemeral' },
      },
    ],
    messages: [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'q' }] },
      { role: 'assistant' as const, content: [{ signature: '', type: 'thinking' as const, thinking: 'pondering' }] },
    ],
  } as unknown as AnthropicMessagesPayload;

  const { captured } = await runAnthropicStages({
    payload: { body: inputBody, anthropicBeta: [] },
  });

  const out = captured!.payload.body as AnthropicMessagesPayload & { cache_control?: unknown };
  assertEquals(out.cache_control, undefined);
  assertEquals('speed' in out, false);
  assertEquals(out.system, [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }]);
  assertEquals(out.tools, [{ name: 't', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }]);
  assertEquals(out.messages[0].content, [{ type: 'text', text: 'q', cache_control: { type: 'ephemeral' } }]);
  assertEquals(out.messages[1].content, [{ signature: '', type: 'thinking', thinking: 'pondering' }]);
});

test('normalizes anthropic-beta tokens for enabled thinking and context_management', async () => {
  const silent = await runAnthropicStages({
    payload: {
      body: {
        model: 'claude-test',
        max_tokens: 10,
        thinking: { type: 'enabled', budget_tokens: 1024 },
        messages: [{ role: 'user', content: 'hi' }],
      },
      anthropicBeta: [],
    },
  });
  assertEquals(silent.captured!.payload.anthropicBeta, ['interleaved-thinking-2025-05-14']);

  const explicit = await runAnthropicStages({
    payload: {
      body: {
        model: 'claude-test',
        max_tokens: 10,
        thinking: { type: 'enabled', budget_tokens: 1024 },
        context_management: { edits: [] },
        messages: [{ role: 'user', content: 'hi' }],
      } as AnthropicMessagesPayload,
      anthropicBeta: ['context-1m-2025-08-07'],
    },
  });
  assertEquals(explicit.captured!.payload.anthropicBeta, ['context-management-2025-06-27']);
});

test('promotes thinking display upstream and simulates omitted display on stream events', async () => {
  assertEquals(resolveAnthropicMessagesDownstreamThinkingDisplay({ thinking: { type: 'adaptive' } }, 'claude-opus-4.7-1m-internal'), 'omitted');
  assertEquals(resolveAnthropicMessagesDownstreamThinkingDisplay({ thinking: { type: 'adaptive' } }, 'claude-opus-4-7-20260219'), 'omitted');
  assertEquals(resolveAnthropicMessagesDownstreamThinkingDisplay({ thinking: { type: 'adaptive' } }, 'claude-opus-4.6'), 'summarized');

  const { captured, items } = await runAnthropicStages({
    model: claudeModel('claude-opus-4-7'),
    payload: {
      body: {
        model: 'claude-opus-4-7',
        max_tokens: 128,
        thinking: { type: 'adaptive' },
        messages: [{ role: 'user', content: 'hi' }],
      },
      anthropicBeta: [],
    },
    streamEvents: [
      { type: 'content_block_start', index: 0, content_block: { signature: '', type: 'thinking', thinking: 'summary prefix' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'summary body' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_unchanged' } },
      { type: 'content_block_stop', index: 0 },
    ],
  });

  const outThinking = captured!.payload.body.thinking;
  assertEquals(outThinking !== undefined && 'display' in outThinking ? outThinking.display : undefined, 'summarized');
  assertEquals(items, [
    { type: 'content_block_start', index: 0, content_block: { signature: '', type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_unchanged' } },
    { type: 'content_block_stop', index: 0 },
  ]);

  const full = await runAnthropicStages({
    model: claudeModel('claude-opus-4-7'),
    payload: {
      body: {
        model: 'claude-opus-4-7',
        max_tokens: 128,
        thinking: { type: 'adaptive', display: 'full' },
        messages: [{ role: 'user', content: 'hi' }],
      },
      anthropicBeta: [],
    },
  });
  const fullThinking = full.captured!.payload.body.thinking;
  assertEquals(fullThinking !== undefined && 'display' in fullThinking ? fullThinking.display : undefined, 'full');
});

const pngHeaderBase64 = ({ width, height }: ImageDimensions): string => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes.set([0x08, 0x02, 0x00, 0x00, 0x00], 24);
  return encodeBase64(bytes);
};

test('compress-images uses explicit scope.services.imageProcessor, handles tool_result images, selects Opus 4.7+ high-res caps, and skips cleanly when processor is undefined', async () => {
  const targets: Array<ImageDimensions | null> = [];
  const spyProcessor: ImageProcessor = {
    compressToWebp: async (_input, target) => {
      targets.push(target);
      return new Uint8Array([1, 2, 3]);
    },
  };

  const nestedImage: AnthropicMessagesImageBlock = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: pngHeaderBase64({ width: 3000, height: 3000 }) },
  };
  const toolResult: AnthropicMessagesToolResultBlock = {
    type: 'tool_result',
    tool_use_id: 'toolu_image',
    content: [{ type: 'text', text: 'screenshot' }, nestedImage],
  };

  const highRes = await runAnthropicStages({
    model: claudeModel('claude-opus-4-7'),
    imageProcessor: spyProcessor,
    payload: {
      body: {
        model: 'claude-opus-4-7',
        max_tokens: 10,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'before' }, toolResult] }],
      },
      anthropicBeta: [],
    },
  });
  assertEquals(getHeader(highRes.captured!.headers, 'copilot-vision-request'), 'true');
  assertEquals(targets[0], { width: 1894, height: 1894 });
  const content = highRes.captured!.payload.body.messages[0].content;
  assert(Array.isArray(content));
  const rewrittenTool = content[1];
  assert(rewrittenTool?.type === 'tool_result' && Array.isArray(rewrittenTool.content));
  const rewrittenImg = rewrittenTool.content[1];
  assert(rewrittenImg?.type === 'image' && rewrittenImg.source.type === 'base64');
  assertEquals(rewrittenImg.source.media_type, 'image/webp');
  assertEquals(rewrittenImg.source.data, 'AQID');

  await runAnthropicStages({
    model: claudeModel('claude-opus-4-6'),
    imageProcessor: spyProcessor,
    payload: {
      body: {
        model: 'claude-opus-4-6',
        max_tokens: 10,
        messages: [{ role: 'user', content: [nestedImage] }],
      },
      anthropicBeta: [],
    },
  });
  assertEquals(targets[1], { width: 1084, height: 1084 });

  const skipped = await runAnthropicStages({
    model: claudeModel('claude-opus-4-7'),
    payload: {
      body: {
        model: 'claude-opus-4-7',
        max_tokens: 10,
        messages: [{ role: 'user', content: [nestedImage] }],
      },
      anthropicBeta: [],
    },
  });
  const skippedContent = skipped.captured!.payload.body.messages[0].content;
  assert(Array.isArray(skippedContent) && skippedContent[0]?.type === 'image' && skippedContent[0].source.type === 'base64');
  expect(skippedContent[0].source.media_type).toBe('image/png');
});

test('compressAnthropicInlineImages reuses compressed WebP across cloned payloads and preserves body/message/tool_result identity when unchanged', async () => {
  let calls = 0;
  const processor: ImageProcessor = {
    compressToWebp: async () => {
      calls += 1;
      return new Uint8Array([1, 2, 3]);
    },
  };

  const initialBody: AnthropicMessagesPayload = {
    model: 'claude-opus-4-7',
    max_tokens: 10,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
        },
      ],
    }],
  };

  const first = await compressAnthropicInlineImages(initialBody, 'claude-opus-4-7', processor);
  assertEquals(calls, 1);
  assert(first !== initialBody);

  const cloned = structuredClone(first);
  const second = await compressAnthropicInlineImages(cloned, 'claude-opus-4-7', processor);
  assertEquals(calls, 1);
  assert(second === cloned);
  assert(second.messages === cloned.messages);
  assert(second.messages[0] === cloned.messages[0]);
  assert(Array.isArray(second.messages[0].content) && Array.isArray(cloned.messages[0].content));
  assert(second.messages[0].content[1] === cloned.messages[0].content[1]);
});

const makeCopilotWireHarness = (upstreamId: string) => {
  clearInProcessCopilotTokenCache();
  let state: unknown = null;
  let version = 1;
  const upstream = stubUpstreamSnapshot({
    id: upstreamId,
    kind: 'copilot',
    config: {
      githubHost: 'github.com',
      githubToken: 'ghu_wire_test',
      user: { id: 1, login: 'octocat', name: null, avatar_url: '' },
    },
  });
  const repo = stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async id => (id === upstreamId
        ? {
            ...upstream,
            sortOrder: 0,
            flagOverrides: {},
            disabledPublicModelIds: [],
            modelPrefix: null,
            hue: 0,
            state,
            createdAt: '2026-08-01T00:00:00.000Z',
            updatedAt: '2026-08-01T00:00:00.000Z',
            version,
          }
        : null),
      saveState: async (_id, mutate) => {
        state = mutate(state, version);
        version += 1;
      },
    },
  });
  const tokenResponse = () => jsonResponse({
    token: 'copilot-wire-tok',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_in: 1800,
    endpoints: { api: 'https://api.individual.githubcopilot.com' },
  });
  return { upstream, repo, tokenResponse };
};

test('copilotAnthropicMessagesCountTokensPipeline accepts Copilot { total_tokens } 200 OK response verbatim', async () => {
  const { upstream, repo, tokenResponse } = makeCopilotWireHarness('copilot-count-tokens-total');
  const testHost = createTestHostScope();
  const entry = entryForUpstreamPipeline('anthropicMessagesCountTokens', copilotAnthropicMessagesCountTokensPipeline);
  const call = testHost.host.run(
    entry,
    {
      'http.headers': [],
      upstream,
      model: claudeModel('claude-test'),
      payload: {
        body: {
          model: 'claude-test',
          max_tokens: 10,
          messages: [{ role: 'user', content: 'hi' }],
        },
        anthropicBeta: [],
      },
    },
    {
      services: stubUpstreamServices({
        repo,
        fetcher: async () => async url => {
          if (new URL(url).pathname === '/copilot_internal/v2/token') return tokenResponse();
          return jsonResponse({ total_tokens: 42 });
        },
      }),
    },
  );

  const result = await call;
  testHost.host.discard(call);
  testHost.host.close();
  await testHost.settle();

  expect(testHost.errors).toEqual([]);
  expect(result.outcome).toEqual({ kind: 'result', value: { total_tokens: 42 } });
});

test('real copilotUpstreamPlugin.pipelines.anthropicMessages sends outbound conversation-compaction and wire-derived x-initiator for compact-trigger payload alongside Copilot auth and base headers', async () => {
  const { upstream, repo, tokenResponse } = makeCopilotWireHarness('copilot-compact-wire');
  let capturedUrl = '';
  let capturedHeaders: Headers | undefined;

  const entry = entryForUpstreamPipeline('anthropicMessages', copilotUpstreamPlugin.pipelines.anthropicMessages!);
  const testHost = createTestHostScope();
  const call = testHost.host.run(
    entry,
    {
      'http.headers': [
        ['x-initiator', 'user'],
        ['x-client-leaked', 'must-strip'],
      ],
      upstream,
      model: claudeModel('claude-test'),
      payload: {
        body: {
          model: 'claude-test',
          max_tokens: 64,
          messages: [{ role: 'user', content: COMPACT_LAST_MESSAGE_TEXT }],
        },
        anthropicBeta: [],
      },
    },
    {
      services: stubUpstreamServices({
        repo,
        fetcher: async () => async (url, init) => {
          if (new URL(url).pathname === '/copilot_internal/v2/token') return tokenResponse();
          capturedUrl = url;
          capturedHeaders = new Headers(init?.headers);
          const messageStart = {
            type: 'message_start',
            message: {
              id: 'msg_wire_1',
              type: 'message',
              role: 'assistant',
              model: 'claude-test',
              content: [],
              stop_reason: null,
              stop_details: null,
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 0 },
            },
          };
          return sseResponse(
            `event: message_start\ndata: ${JSON.stringify(messageStart)}\n\n`
            + 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          );
        },
      }),
    },
  );

  const result = await call;
  expect(result.outcome.kind).toBe('stream');
  if (result.outcome.kind !== 'stream') throw new Error('expected stream outcome');
  const collected = await collectManagedStream(testHost.host, result.outcome.stream);
  testHost.host.discard(call);
  testHost.host.close();
  await testHost.settle();

  expect(testHost.errors).toEqual([]);
  expect(collected.ok).toBe(true);
  expect(capturedUrl).toBe('https://api.individual.githubcopilot.com/v1/messages');
  expect(capturedHeaders?.get('x-initiator')).toBe('user');
  expect(capturedHeaders?.get('x-interaction-type')).toBe('conversation-compaction');
  expect(capturedHeaders?.get('authorization')).toBe('Bearer copilot-wire-tok');
  expect(capturedHeaders?.get('editor-version')).toMatch(/^vscode\//);
  expect(capturedHeaders?.get('x-request-id')).toBeTruthy();
  expect(capturedHeaders?.get('x-client-leaked')).toBeNull();
});
