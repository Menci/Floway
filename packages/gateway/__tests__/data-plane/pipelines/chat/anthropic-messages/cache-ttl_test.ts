import { afterEach, describe, expect, test, vi } from 'vitest';

import { overrideAnthropicMessagesCacheTtl } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/lib/cache-ttl.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  buildCustomUpstreamRecord,
  requestApp,
  setupAppTest,
  sseAnthropicMessagesResponse,
  warmModelsForTest,
} from '../../../../test-utils/app.ts';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';

afterEach(() => {
  vi.restoreAllMocks();
});

const EXTENDED_CACHE_TTL_BETA = 'extended-cache-ttl-2025-04-11';

describe('overrideAnthropicMessagesCacheTtl', () => {
  test('rewrites every existing ephemeral breakpoint across top-level, tools, system, messages, and tool_result without creating new ones', () => {
    const payload = {
      max_tokens: 128,
      cache_control: { type: 'ephemeral', ttl: '5m' },
      tools: [
        { name: 'uncached', input_schema: { type: 'object' } },
        { name: 'cached', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } },
      ],
      system: [
        { type: 'text', text: 'sys-1' },
        { type: 'text', text: 'sys-2', cache_control: { type: 'ephemeral', scope: 'global' } },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'plain' },
            { type: 'text', text: 'marked', cache_control: { type: 'ephemeral', ttl: '5m' } },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: [
                { type: 'text', text: 'nested-plain' },
                { type: 'text', text: 'nested-marked', cache_control: { type: 'ephemeral' } },
              ],
            },
          ],
        },
      ],
    } as unknown as AnthropicMessagesPayloadEx;

    const forced1h = overrideAnthropicMessagesCacheTtl(payload, ['prompt-caching-scope-2026-01-05'], '1h');
    expect(forced1h.anthropicBeta).toEqual(['prompt-caching-scope-2026-01-05', EXTENDED_CACHE_TTL_BETA]);
    expect((forced1h.payload as AnthropicMessagesPayloadEx & { cache_control?: unknown }).cache_control).toEqual({
      type: 'ephemeral',
      ttl: '1h',
    });
    expect(forced1h.payload.tools?.[0]).not.toHaveProperty('cache_control');
    expect((forced1h.payload.tools?.[1] as Record<string, unknown>).cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect((forced1h.payload.system as Array<Record<string, unknown>>)[0]).not.toHaveProperty('cache_control');
    expect((forced1h.payload.system as Array<Record<string, unknown>>)[1].cache_control).toEqual({
      type: 'ephemeral',
      scope: 'global',
      ttl: '1h',
    });
    const userContent = forced1h.payload.messages[0].content as Array<Record<string, unknown>>;
    expect(userContent[0]).not.toHaveProperty('cache_control');
    expect(userContent[1].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    const nested = userContent[2].content as Array<Record<string, unknown>>;
    expect(nested[0]).not.toHaveProperty('cache_control');
    expect(nested[1].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });

    // Forcing 5m omits `ttl` while preserving sibling fields such as `scope`.
    const forced5m = overrideAnthropicMessagesCacheTtl(forced1h.payload, forced1h.anthropicBeta, '5m');
    expect((forced5m.payload as AnthropicMessagesPayloadEx & { cache_control?: unknown }).cache_control).toEqual({
      type: 'ephemeral',
    });
    expect((forced5m.payload.system as Array<Record<string, unknown>>)[1].cache_control).toEqual({
      type: 'ephemeral',
      scope: 'global',
    });
    expect(((forced5m.payload.messages[0].content as Array<Record<string, unknown>>)[1]).cache_control).toEqual({
      type: 'ephemeral',
    });
    expect(forced5m.anthropicBeta).toBe(forced1h.anthropicBeta);

    // Off is a zero-copy pass-through.
    const untouched = overrideAnthropicMessagesCacheTtl(payload, ['prompt-caching-scope-2026-01-05'], 'off');
    expect(untouched.payload).toBe(payload);
  });

  test('leaves requests without existing cache breakpoints untouched and omits the extended TTL beta header', () => {
    const payload: AnthropicMessagesPayloadEx = {
      max_tokens: 64,
      system: 'plain system',
      messages: [{ role: 'user', content: 'hello' }],
    };
    const beta = ['interleaved-thinking-2025-05-14'];
    const result = overrideAnthropicMessagesCacheTtl(payload, beta, '1h');
    expect(result.payload).toBe(payload);
    expect(result.anthropicBeta).toBe(beta);
  });
});

describe('Anthropic Messages cache TTL client setting end-to-end', () => {
  const setupAnthropicUpstream = async () => {
    const ctx = await setupAppTest();
    await ctx.repo.upstreams.deleteAll();
    await saveUpstreamForTest(
      ctx.repo.upstreams,
      buildCustomUpstreamRecord({
        id: 'up_anthropic_cache',
        name: 'Anthropic Cache Upstream',
        config: {
          baseUrl: 'https://anthropic.example/v1',
          apiKey: 'sk-upstream',
          ingressHeadersRules: [],
          endpoints: { anthropicMessages: {} },
          modelsFetch: { enabled: false, authStyle: 'x-api-key' },
        },
      }),
      {
        manualModels: [
          {
            upstreamModelId: 'claude-sonnet-4-6',
            kind: 'chat',
            endpoints: { anthropicMessages: {} },
          },
        ],
      },
    );
    await warmModelsForTest();
    return ctx;
  };

  test('applies global -> user -> key inheritance across /v1/messages, /v1/messages/count_tokens, and translated /v1/responses', async () => {
    const { repo, apiKey } = await setupAnthropicUpstream();
    const seen: Array<{ url: string; beta: string | null; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const body = JSON.parse(await request.text()) as Record<string, unknown>;
      seen.push({
        url: request.url,
        beta: request.headers.get('anthropic-beta'),
        body,
      });
      if (request.url.endsWith('/messages/count_tokens')) {
        return Response.json({ input_tokens: 42 });
      }
      return sseAnthropicMessagesResponse({
        id: 'msg_cache_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 2 },
      });
    });

    await repo.clientSettings.save('global', 'global', { anthropicMessagesCacheTtl: '1h' });

    // Native /v1/messages inherits global 1h on existing breakpoints and adds extended-cache-ttl beta.
    const nativeRes = await requestApp('/v1/messages', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 64,
        stream: true,
        system: [{ type: 'text', text: 'Be helpful', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(nativeRes.status).toBe(200);
    await nativeRes.text();
    expect(seen[0]?.beta).toContain(EXTENDED_CACHE_TTL_BETA);
    expect((seen[0]?.body.system as Array<Record<string, unknown>>)[0]?.cache_control).toEqual({
      type: 'ephemeral',
      ttl: '1h',
    });

    // /v1/messages/count_tokens applies the same override.
    const countRes = await requestApp('/v1/messages/count_tokens', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        system: [{ type: 'text', text: 'Count me', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(countRes.status).toBe(200);
    expect((seen[1]?.body.system as Array<Record<string, unknown>>)[0]?.cache_control).toEqual({
      type: 'ephemeral',
      ttl: '1h',
    });

    // Translated /v1/responses -> Anthropic Messages also upgrades synthesized cache breakpoints to 1h.
    const translatedRes = await requestApp('/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        instructions: 'System prompt',
        input: 'Hello',
        stream: true,
      }),
    });
    expect(translatedRes.status).toBe(200);
    await translatedRes.text();
    expect(seen[2]?.beta).toContain(EXTENDED_CACHE_TTL_BETA);
    expect((seen[2]?.body.system as Array<Record<string, unknown>>)[0]?.cache_control).toEqual({
      type: 'ephemeral',
      ttl: '1h',
    });

    // Explicit key override to 5m strips caller's `ttl: '1h'` back to omitted default 5m.
    await repo.clientSettings.save('key', apiKey.id, { anthropicMessagesCacheTtl: '5m' });
    const forced5mRes = await requestApp('/v1/messages', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 64,
        stream: true,
        system: [{ type: 'text', text: 'Be helpful', cache_control: { type: 'ephemeral', ttl: '1h' } }],
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(forced5mRes.status).toBe(200);
    await forced5mRes.text();
    expect((seen[3]?.body.system as Array<Record<string, unknown>>)[0]?.cache_control).toEqual({
      type: 'ephemeral',
    });

    // Explicit key override to 'off' overrides global 1h and passes caller's TTL verbatim.
    await repo.clientSettings.save('key', apiKey.id, { anthropicMessagesCacheTtl: 'off' });
    const disabledRes = await requestApp('/v1/messages', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 64,
        stream: true,
        system: [{ type: 'text', text: 'Be helpful', cache_control: { type: 'ephemeral', ttl: '5m' } }],
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(disabledRes.status).toBe(200);
    await disabledRes.text();
    expect((seen[4]?.body.system as Array<Record<string, unknown>>)[0]?.cache_control).toEqual({
      type: 'ephemeral',
      ttl: '5m',
    });
  });
});
