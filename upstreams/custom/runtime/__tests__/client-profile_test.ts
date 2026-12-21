import { describe, expect, test } from 'vitest';

import { projectCustomManualModels, projectCustomModels } from '../src/models.ts';
import { customPipelines } from '../src/pipelines/index.ts';
import { isReplayableBody, readReplayableBody, type FetchInit } from '@floway-dev/http';
import { jsonResponse, runPipeline } from '@floway-dev/test-utils';
import type { UpstreamRecord } from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamOptions, stubUpstreamServices, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

const record = (clientProfile?: 'claude-code', optionOverrides: UpstreamRecord['optionOverrides'] = {}): UpstreamRecord => ({
  id: 'relay', kind: 'custom', name: 'Relay', enabled: true, usageRefreshIntervalMinutes: 0, sortOrder: 0,
  createdAt: '', updatedAt: '', hue: 200, disabledPublicModelIds: [], proxyFallbackList: [], modelPrefix: null, state: null,
  optionOverrides,
  config: { baseUrl: 'https://relay.example', apiKey: 'key', endpoints: { anthropicMessages: {} }, ingressHeadersRules: [], modelsFetch: { enabled: true, authStyle: 'bearer' }, ...(clientProfile ? { clientProfile } : {}) },
});

const readBody = async (body: FetchInit['body']): Promise<Record<string, unknown>> => {
  const init = isReplayableBody(body) ? await readReplayableBody(body) : body;
  return JSON.parse(await new Response(init).text()) as Record<string, unknown>;
};

const capture = () => {
  const requests: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
  const services = stubUpstreamServices({
    http: {
      fetcher: () => async (_url, init) => {
        requests.push({ headers: new Headers(init?.headers as HeadersInit), body: await readBody(init?.body) });
        return jsonResponse({ input_tokens: 9 });
      },
    },
  });
  return { services, requests };
};

const model = (strip = false) => stubUpstreamModel({ upstreamModelId: 'claude-sonnet-5-1', options: stubUpstreamOptions({ anthropicMessagesStripBillingAttribution: strip }) });

describe('Custom Claude Code client profile', () => {
  test('projects defaults below operator and model options for manual and auto models', () => {
    const manual = [{ upstreamModelId: 'claude-sonnet-5-1', kind: 'generation' as const, endpoints: { anthropicMessages: {} } }];
    const plain = projectCustomModels(record(), manual, { data: [{ id: 'auto' }] });
    expect(plain[0]!.options.anthropicMessagesStripBillingAttribution).toBe(true);
    const profiled = projectCustomModels(record('claude-code'), manual, { data: [{ id: 'auto' }] });
    expect(profiled.map(row => row.options.anthropicMessagesStripBillingAttribution)).toEqual([false, false]);
    expect(profiled.map(row => row.options.inlineSystem)).toEqual(['rewrite-disallowed', 'rewrite-disallowed']);
    const overridden = projectCustomManualModels(record('claude-code', { anthropicMessagesStripBillingAttribution: true }), manual);
    expect(overridden[0]!.options.anthropicMessagesStripBillingAttribution).toBe(true);
  });

  test('reshapes non-Claude traffic, keeps caller beta tokens, and emits the synthesized session header', async () => {
    const { services, requests } = capture();
    const upstream = stubUpstreamSnapshot({ id: 'relay', config: record('claude-code').config });
    await runPipeline(customPipelines.anthropicMessages, {
      upstream, model: model(), 'inbound.http.headers': [['user-agent', 'curl/8']], anthropicBeta: ['custom-token', 'claude-code-20250219'],
      payload: { max_tokens: undefined!, messages: [{ role: 'user', content: 'hello' }], system: 'concise' },
    }, services);
    expect(requests).toHaveLength(1);
    const sent = requests[0]!;
    expect(sent.headers.get('user-agent')).toBe('claude-cli/2.1.333 (external, cli)');
    expect(sent.headers.get('x-stainless-runtime-version')).toBe('v26.12.1');
    expect(sent.headers.has('x-stainless-helper-method')).toBe(false);
    expect(sent.headers.get('anthropic-beta')?.split(',')).toContain('custom-token');
    expect(sent.headers.get('anthropic-beta')?.split(',').filter(value => value === 'claude-code-20250219')).toHaveLength(1);
    expect(sent.headers.get('anthropic-beta')).not.toContain('oauth-2025-04-20');
    expect(sent.headers.get('x-api-key')).toBe('key');
    expect(sent.headers.get('x-claude-code-session-id')).toBeTruthy();
    expect(sent.body.max_tokens).toBe(32768);
    const system = sent.body.system as Array<{ text: string; cache_control?: unknown }>;
    expect(system).toHaveLength(3);
    expect(system[1]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(system[2]!.text).toContain('# Harness');
    expect(system[2]!.cache_control).toEqual({ type: 'ephemeral' });
  });

  test('passes genuine Claude Code requests through and does not leak profile headers into other protocols', async () => {
    const { services, requests } = capture();
    const upstream = stubUpstreamSnapshot({ config: record('claude-code').config });
    const userId = JSON.stringify({ device_id: 'a'.repeat(64), account_uuid: '', session_id: '22222222-2222-4222-8222-222222222222' });
    const system = [{ type: 'text' as const, text: 'x-anthropic-billing-header: cc_version=2.1.280; cc_entrypoint=cli;' }];
    await runPipeline(customPipelines.anthropicMessages, {
      upstream, model: model(), 'inbound.http.headers': [['user-agent', 'claude-cli/2.1.280 (external, cli)'], ['x-app', 'cli'], ['anthropic-version', '2023-06-01']], anthropicBeta: ['claude-code-20250219'],
      payload: { max_tokens: 4096, system, metadata: { user_id: userId }, messages: [{ role: 'user', content: 'hello' }] },
    }, services);
    expect(requests[0]!.headers.get('user-agent')).toBe('claude-cli/2.1.280 (external, cli)');
    expect(requests[0]!.body.system).toEqual(system);
    expect(requests[0]!.body.metadata).toEqual({ user_id: userId });
    await runPipeline(customPipelines.openaiChatCompletions, {
      upstream, model: model(), 'inbound.http.headers': [['user-agent', 'claude-cli/2.1.280 (external, cli)'], ['x-app', 'cli']], payload: { messages: [{ role: 'user', content: 'hello' }] },
    }, services);
    expect(requests[1]!.headers.has('user-agent')).toBe(false);
    expect(requests[1]!.headers.has('x-app')).toBe(false);
  });

  test('strips billing when overridden and leaves count-tokens payload untouched', async () => {
    const { services, requests } = capture();
    const upstream = stubUpstreamSnapshot({ config: record('claude-code').config });
    await runPipeline(customPipelines.anthropicMessages, {
      upstream, model: model(true), 'inbound.http.headers': [], anthropicBeta: ['claude-code-20250219'], payload: { max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }] },
    }, services);
    const system = requests[0]!.body.system as Array<{ text: string }>;
    expect(system.some(block => block.text.includes('x-anthropic-billing-header'))).toBe(false);
    expect(requests[0]!.headers.get('anthropic-beta')).not.toContain('claude-code-20250219');
    await runPipeline(customPipelines.anthropicMessagesCountTokens, {
      upstream, model: model(), 'inbound.http.headers': [], anthropicBeta: [], payload: { max_tokens: undefined!, messages: [{ role: 'user', content: 'hello' }] },
    }, services);
    expect(requests[1]!.body.system).toBeUndefined();
    expect(requests[1]!.body.max_tokens).toBeUndefined();
    expect(requests[1]!.headers.get('user-agent')).toBe('claude-cli/2.1.333 (external, cli)');
  });
});
