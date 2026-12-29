import { describe, expect, it } from 'vitest';

import { adaptDeepSeekWebSearch } from '../../../../src/pipelines/chat/openai-responses/lib/shape.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import { invokeHttpEntry, parseSseEvents, seedUpstreamModel, withStubResponses } from './fixtures.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { ok } from '@floway-dev/pipeline';
import {
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const native = stubUpstreamOptions({ vendorDialect: 'deepseek', openaiResponsesWebSearch: 'native' });
const clientTool = { type: 'function', name: 'web_search', parameters: null, strict: false } as const;

describe('DeepSeek native Responses search', () => {
  it('dispatches native search without a gateway search backend and relays the search lifecycle and citations', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, { model: { options: native } });
    const sent: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const source = { type: 'url' as const, url: 'https://example.org/', title: 'Example' };
    const search = {
      type: 'web_search_call' as const, id: 'srv_search_1', status: 'completed' as const,
      action: { type: 'search' as const, queries: ['example'], sources: [source] },
    };
    const citation = { type: 'url_citation' as const, url: source.url, title: source.title, start_index: 0, end_index: 7 };
    const events = openaiResponsesResultToEvents({
      id: 'resp_native', object: 'response', status: 'completed', model: 'gpt-test', error: null, incomplete_details: null,
      output: [search, {
        type: 'message', id: 'msg_native', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'Example', annotations: [citation] }],
      }],
    });
    const request = (body: unknown) => withStubResponses({
      onGenerate: async ({ payload }) => {
        sent.push(payload);
        return { response: { kind: 'events', events: events.map(frame => ok(frame.event)) } };
      },
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, { body }));
    const { response, bodyText } = await request({
      model: 'gpt-test', stream: true, input: 'Look up example', reasoning: { effort: 'high' },
      tools: [{ type: 'web_search', external_web_access: true, user_location: { type: 'approximate', country: 'CN' } }, clientTool],
      tool_choice: 'auto',
    });
    expect(response.status, bodyText).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.tools).toEqual([{ type: 'deepseek_web_search', external_web_access: true }, clientTool]);
    expect(sent[0]?.tool_choice).toBe('auto');
    const frames = parseSseEvents(bodyText);
    expect(frames.filter(frame => frame.event?.startsWith('response.web_search_call.')).map(frame => frame.event)).toEqual([
      'response.web_search_call.in_progress', 'response.web_search_call.searching', 'response.web_search_call.completed',
    ]);
    const terminal = JSON.parse(frames.find(frame => frame.event === 'response.completed')!.data);
    expect(terminal.response.output).toContainEqual(search);
    expect(terminal.response.output).toContainEqual(expect.objectContaining({
      type: 'message', content: [{ type: 'output_text', text: 'Example', annotations: [citation] }],
    }));
    const followUp = await request({
      model: 'gpt-test', stream: false,
      input: [{ role: 'user', content: 'Look up example' }, ...terminal.response.output, { role: 'user', content: 'Which site?' }],
      tools: [{ type: 'deepseek_web_search' }],
    });
    expect(followUp.response.status, followUp.bodyText).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.input).toContainEqual(expect.objectContaining({ type: search.type, action: search.action }));
    expect(sent[1]?.tools).toEqual([{ type: 'deepseek_web_search' }]);
    expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
  });

  it('maps dated and preview tools and selectors without rewriting search history', () => {
    const payload: CanonicalOpenAIResponsesPayload = {
      tools: [{ type: 'web_search_preview', filters: { allowed_domains: ['example.org'] }, search_context_size: 'low' }],
      reasoning: { effort: 'none' },
      tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'web_search_preview' }, clientTool] },
      input: [
        { type: 'additional_tools', role: 'developer', tools: [{ type: 'web_search_2025_08_26' }] },
        { type: 'tool_search_output', tools: [{ type: 'web_search_preview_2025_03_11' }], call_id: 'call_1', execution: 'client', status: 'completed' },
        { type: 'web_search_call', action: { type: 'search', query: 'one' } },
        { type: 'web_search_call', action: { type: 'search', queries: ['two', 'three'] } },
      ],
    };
    const before = structuredClone(payload);
    const mapped = adaptDeepSeekWebSearch(payload, native);
    expect(mapped.tools).toEqual([{ ...payload.tools![0], type: 'deepseek_web_search' }]);
    expect(mapped.reasoning).toEqual({ effort: 'none' });
    expect(mapped.tool_choice).toEqual({ type: 'allowed_tools', mode: 'auto', tools: [{ type: 'deepseek_web_search' }, clientTool] });
    expect(mapped.input.slice(0, 2)).toMatchObject([
      { tools: [{ type: 'deepseek_web_search' }] },
      { tools: [{ type: 'deepseek_web_search' }] },
    ]);
    expect(mapped.input.slice(2)).toEqual(before.input.slice(2));
    expect(payload).toEqual(before);
    expect(adaptDeepSeekWebSearch(mapped, native)).toEqual(mapped);
  });

  it('preserves explicit tool selection and leaves other dialects, functions and the Floway shim alone', () => {
    const payload: CanonicalOpenAIResponsesPayload = {
      tools: [{ type: 'web_search' }, clientTool], input: [], tool_choice: { type: 'web_search' },
    };
    expect(adaptDeepSeekWebSearch(payload, native).tool_choice).toEqual({ type: 'deepseek_web_search' });
    expect(adaptDeepSeekWebSearch(payload, { ...native, vendorDialect: 'standard' })).toBe(payload);
    expect(adaptDeepSeekWebSearch(payload, { ...native, openaiResponsesWebSearch: 'shim' })).toBe(payload);
    const named = { ...payload, tools: [clientTool], tool_choice: { type: 'function' as const, name: 'web_search' } };
    expect(adaptDeepSeekWebSearch(named, native)).toEqual(named);
  });
});
