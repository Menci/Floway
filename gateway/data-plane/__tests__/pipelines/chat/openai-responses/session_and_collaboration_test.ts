import { describe, expect, it } from 'vitest';

import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import {
  invokeHttpEntry,
  makeSimpleResponseEvents,
  parseSseEvents,
  seedUpstreamModel,
  withStubResponses,
} from './fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import type { TextValue } from '@floway-dev/json-shared';
import { ok } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

describe('OpenAI Responses consolidated session stage and collaboration-shim', () => {
  it('persists store:true turns into per-request gatewayRepo and hydrates previous_response_id on turn 2', async () => {
    const env = createTestPipelineEnv({
      auth: { clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }) },
    });
    await env.repo.apiKeys.save(env.services.auth.apiKey);
    await seedUpstreamModel(env.repo);

    const seenPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenPayloads.push(payload);
        const replyText = seenPayloads.length === 1 ? 'First turn answer' : 'Second turn answer';
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              text: replyText,
              responseId: `resp_up_${seenPayloads.length}`,
              previousResponseId: seenPayloads.length === 1 ? 'resp_up_leaked' : null,
              messageId: `msg_${seenPayloads.length}`,
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      const turn1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          input: 'Remember secret code 42',
        },
      });
      expect(turn1.response.status, turn1.bodyText).toBe(200);
      const turn1Json = JSON.parse(turn1.bodyText) as { id: string; previous_response_id: string | null };
      expect(turn1Json.id).toMatch(/^resp_/);
      expect(turn1Json.previous_response_id).toBeNull();

      // Verify turn 2 hydrates full turn 1 input + output from per-request repo
      // and echoes the client's Floway previous_response_id despite upstream null.
      const turn2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: turn1Json.id,
          input: 'What was the code?',
        },
      });
      expect(turn2.response.status, turn2.bodyText).toBe(200);
      const turn2Json = JSON.parse(turn2.bodyText) as { previous_response_id: string | null };
      expect(turn2Json.previous_response_id).toBe(turn1Json.id);
      expect(seenPayloads).toHaveLength(2);
      const turn2Payload = seenPayloads[1]!;
      expect(turn2Payload.previous_response_id).toBeUndefined();
      const serializedInput = JSON.stringify(turn2Payload.input);
      expect(serializedInput).toContain('Remember secret code 42');
      expect(serializedInput).toContain('First turn answer');
      expect(serializedInput).toContain('What was the code?');
    });
  });

  it('returns verbatim 400 previous_response_not_found and 404 item_not_found errors from consolidated session', async () => {
    const env = createTestPipelineEnv({
      auth: { clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }) },
    });
    await env.repo.apiKeys.save(env.services.auth.apiKey);
    await seedUpstreamModel(env.repo);

    await withStubResponses({}, async () => {
      const missingPrev = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'gpt-test',
          stream: false,
          previous_response_id: 'resp_does_not_exist',
          input: 'follow up',
        },
      });
      expect(missingPrev.response.status).toBe(400);
      expect(JSON.parse(missingPrev.bodyText)).toMatchObject({
        error: {
          type: 'invalid_request_error',
          param: 'previous_response_id',
          code: 'previous_response_not_found',
        },
      });

      const missingItem = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [{ type: 'item_reference', id: 'item_missing_123' }],
        },
      });
      expect(missingItem.response.status).toBe(404);
      expect(JSON.parse(missingItem.bodyText)).toMatchObject({
        error: {
          type: 'invalid_request_error',
          code: null,
          message: "Item with id 'item_missing_123' not found.",
        },
      });
    });
  });

  it('fails closed on encrypted collaboration history with failover-eligible 400 so failover succeeds on non-shimmed candidate', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_shimmed',
      model: {
        id: 'gpt-collab',
        options: stubUpstreamOptions({ openaiResponsesCollaboration: 'shim' }),
      },
    });
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_native',
      model: {
        id: 'gpt-collab',
        options: stubUpstreamOptions({ openaiResponsesCollaboration: 'native' }),
      },
    });

    const dialedUpstreams: string[] = [];
    const encryptedRequest = {
      model: 'gpt-collab',
      stream: false,
      tools: [{
        type: 'namespace',
        name: 'collaboration',
        description: 'Agent collaboration',
        tools: [{
          type: 'function',
          name: 'send_message',
          description: 'Send a message',
          parameters: {
            type: 'object',
            properties: { message: { type: 'string', encrypted: true } },
          },
        }],
      }],
      input: [
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          namespace: 'collaboration',
          name: 'send_message',
          arguments: '{"message":"ciphertext"}',
          encrypted_function_args: ['message'],
        },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: 'delivered',
        },
      ],
    };

    const res = await withStubResponses({
      onGenerate: async ({ upstreamId }) => {
        dialedUpstreams.push(upstreamId);
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-collab', text: `Served by ${upstreamId}` }).map(e => ok(e)),
          },
        };
      },
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, { body: encryptedRequest }));
    expect(res.response.status, res.bodyText).toBe(200);
    expect(dialedUpstreams).toEqual(['up_native']);
    const parsed = JSON.parse(res.bodyText) as { output: { type: string; content?: { text: string }[] }[] };
    expect(parsed.output.find(i => i.type === 'message')?.content?.[0]?.text).toBe('Served by up_native');
  });

  it('returns HTTP 400 (not 502 panic) when all candidates have collaboration-shim and history has encrypted collaboration args', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_shimmed_only',
      model: {
        id: 'gpt-collab-only',
        options: stubUpstreamOptions({ openaiResponsesCollaboration: 'shim' }),
      },
    });

    const res = await withStubResponses({}, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'gpt-collab-only',
        stream: false,
        tools: [{
          type: 'namespace',
          name: 'collaboration',
          description: 'Agent collaboration',
          tools: [{
            type: 'function',
            name: 'send_message',
            description: 'Send a message',
            parameters: { type: 'object', properties: { message: { type: 'string' } } },
          }],
        }],
        input: [
          {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            namespace: 'collaboration',
            name: 'send_message',
            arguments: '{"message":"ciphertext"}',
            encrypted_function_args: ['message'],
          },
        ],
      },
    }));
    expect(res.response.status).toBe(400);
    expect(JSON.parse(res.bodyText)).toMatchObject({
      error: {
        type: 'invalid_request_error',
        code: 'encrypted_collaboration_history_unsupported',
      },
    });
  });

  it('rewrites plaintext collaboration namespace on ingress and restores client namespace and empty encrypted_function_args on egress', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-collab-plain',
        options: stubUpstreamOptions({ openaiResponsesCollaboration: 'shim' }),
      },
    });

    const capturedPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const res = await withStubResponses({
      onGenerate: async ({ payload }) => {
        capturedPayloads.push(payload);
        const fnItem: OpenAIResponsesOutputItemEx = {
          type: 'function_call',
          id: 'fc_out_1',
          call_id: 'call_out_1',
          namespace: 'collaboration-optimize',
          name: 'send_message',
          arguments: '{"message":"hello peer"}',
          status: 'completed',
        };
        const base: OpenAIResponsesResultEx = {
          id: 'resp_up_collab',
          object: 'response',
          model: 'gpt-collab-plain',
          status: 'in_progress',
          output: [],
          error: null,
          incomplete_details: null,
        };
        const events: OpenAIResponsesStreamEventEx[] = [
          { type: 'response.created', sequence_number: 0, response: base },
          {
            type: 'response.output_item.added',
            sequence_number: 1,
            output_index: 0,
            item: { ...fnItem, status: 'in_progress', arguments: '' },
          },
          {
            type: 'response.function_call_arguments.done',
            sequence_number: 2,
            item_id: 'fc_out_1',
            output_index: 0,
            arguments: '{"message":"hello peer"}',
          },
          {
            type: 'response.output_item.done',
            sequence_number: 3,
            output_index: 0,
            item: fnItem,
          },
          {
            type: 'response.completed',
            sequence_number: 4,
            response: { ...base, status: 'completed', output: [fnItem], usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } },
          },
        ];
        return { response: { kind: 'events', events: events.map(e => ok(e)) } };
      },
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'gpt-collab-plain',
        stream: false,
        tools: [{
          type: 'namespace',
          name: 'collaboration',
          description: 'Agent collaboration',
          tools: [{
            type: 'function',
            name: 'send_message',
            description: 'Send a message',
            parameters: {
              type: 'object',
              properties: { message: { type: 'string', encrypted: true } },
            },
          }],
        }],
        input: 'Tell peer hello',
      },
    }));

    expect(res.response.status, res.bodyText).toBe(200);
    expect(capturedPayloads).toHaveLength(1);
    const wireTool = capturedPayloads[0]!.tools?.[0] as { type: string; name: string; tools: { parameters: { properties: { message: Record<string, unknown> } } }[] };
    expect(wireTool.name).toBe('collaboration-optimize');
    expect(wireTool.tools[0]!.parameters.properties.message.encrypted).toBeUndefined();

    const parsed = JSON.parse(res.bodyText) as { output: Record<string, unknown>[] };
    const restoredCall = parsed.output.find(item => item.type === 'function_call');
    expect(restoredCall).toMatchObject({
      type: 'function_call',
      namespace: 'collaboration',
      name: 'send_message',
      encrypted_function_args: [],
    });
  });

  it('preserves the Chat tool name and marks translated collaboration calls as plaintext', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-collab-chat-target',
        endpoints: { openaiChatCompletions: {} },
        options: stubUpstreamOptions({ openaiResponsesCollaboration: 'shim' }),
      },
    });

    const args = '{"task_name":"peer","message":"hello peer"}';
    const chatName = 'collaboration_spawn_agent';
    const flatName = 'collaboration__spawn_agent';
    const capturedTools: unknown[] = [];
    const res = await withStubResponses({
      onChatCompletions: async ({ payload }) => {
        capturedTools.push(payload.tools?.[0]);
        return [
          {
            id: 'chatcmpl_collab_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-collab-chat-target',
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  { index: 0, id: 'call_1', type: 'function', function: { name: chatName, arguments: args } },
                  { index: 1, id: 'call_2', type: 'function', function: { name: flatName, arguments: '{}' } },
                ],
              },
              finish_reason: 'tool_calls',
            }],
          },
          {
            id: 'chatcmpl_collab_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-collab-chat-target',
            choices: [],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          },
        ];
      },
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'gpt-collab-chat-target',
        stream: true,
        tools: [{
          type: 'namespace',
          name: 'collaboration',
          description: 'Agent collaboration',
          tools: [{
            type: 'function',
            name: 'spawn_agent',
            description: 'Spawn an agent',
            parameters: {
              type: 'object',
              properties: { task_name: { type: 'string' }, message: { type: 'string', encrypted: true } },
            },
          }],
        }, { type: 'function', name: flatName, parameters: { type: 'object' } }],
        input: 'Tell peer hello',
      },
    }));

    expect(res.response.status, res.bodyText).toBe(200);
    const events = parseSseEvents(res.bodyText)
      .filter(frame => frame.data !== '[DONE]')
      .map(frame => JSON.parse(frame.data) as OpenAIResponsesStreamEventEx);
    const call = { namespace: 'collaboration', name: 'spawn_agent', encrypted_function_args: [] };
    const added = events.find(e => e.type === 'response.output_item.added' && e.item.type === 'function_call');
    const done = events.find(e => e.type === 'response.output_item.done' && e.item.type === 'function_call');
    const completed = events.find(e => e.type === 'response.completed');
    const calls = completed?.response.output.filter(item => item.type === 'function_call');

    expect(capturedTools).toMatchObject([{ type: 'function', function: { name: chatName } }]);
    expect(capturedTools[0]).not.toHaveProperty('function.parameters.properties.message.encrypted');
    expect(added).toMatchObject({ item: call });
    expect(events.find(e => e.type === 'response.function_call_arguments.done')).toMatchObject({
      arguments: args, encrypted_function_args: [],
    });
    expect(done).toMatchObject({ item: { ...call, arguments: args } });
    expect(calls).toMatchObject([{ ...call, arguments: args }, { name: flatName, arguments: '{}' }]);
    expect(calls?.[1]).not.toHaveProperty('encrypted_function_args');
  });

  it('forces the collaboration shim on translated targets even when openaiResponsesCollaboration is native', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      upstreamId: 'up_chat_native_opt',
      model: {
        id: 'gpt-collab-chat-native-opt',
        endpoints: { openaiChatCompletions: {} },
        options: stubUpstreamOptions({ openaiResponsesCollaboration: 'native' }),
      },
    });

    const args = '{"task_name":"peer","message":"hello peer"}';
    const capturedTools: unknown[] = [];
    const plaintextRes = await withStubResponses({
      onChatCompletions: async ({ payload }) => {
        capturedTools.push(payload.tools?.[0]);
        return [
          {
            id: 'chatcmpl_collab_native_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-collab-chat-native-opt',
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  { index: 0, id: 'call_1', type: 'function', function: { name: 'collaboration_spawn_agent', arguments: args } },
                ],
              },
              finish_reason: 'tool_calls',
            }],
          },
          {
            id: 'chatcmpl_collab_native_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-collab-chat-native-opt',
            choices: [],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          },
        ];
      },
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'gpt-collab-chat-native-opt',
        stream: false,
        tools: [{
          type: 'namespace',
          name: 'collaboration',
          description: 'Agent collaboration',
          tools: [{
            type: 'function',
            name: 'spawn_agent',
            description: 'Spawn an agent',
            parameters: {
              type: 'object',
              properties: { task_name: { type: 'string' }, message: { type: 'string', encrypted: true } },
            },
          }],
        }],
        input: 'Spawn peer',
      },
    }));

    expect(plaintextRes.response.status, plaintextRes.bodyText).toBe(200);
    expect(capturedTools[0]).not.toHaveProperty('function.parameters.properties.message.encrypted');
    const parsed = JSON.parse(plaintextRes.bodyText) as { output: Record<string, unknown>[] };
    expect(parsed.output.find(item => item.type === 'function_call')).toMatchObject({
      namespace: 'collaboration',
      name: 'spawn_agent',
      arguments: args,
      encrypted_function_args: [],
    });

    // Encrypted history still rejects fail-closed on a translated target even
    // when configured as `'native'`, so failover can reach a native Responses
    // candidate or surface HTTP 400 when none exists.
    const encryptedRes = await withStubResponses({}, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'gpt-collab-chat-native-opt',
        stream: false,
        tools: [{
          type: 'namespace',
          name: 'collaboration',
          description: 'Agent collaboration',
          tools: [{
            type: 'function',
            name: 'send_message',
            description: 'Send a message',
            parameters: { type: 'object', properties: { message: { type: 'string', encrypted: true } } },
          }],
        }],
        input: [{
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          namespace: 'collaboration',
          name: 'send_message',
          arguments: '{"message":"ciphertext"}',
          encrypted_function_args: ['message'],
        }],
      },
    }));

    expect(encryptedRes.response.status).toBe(400);
    expect(JSON.parse(encryptedRes.bodyText)).toMatchObject({
      error: {
        type: 'invalid_request_error',
        code: 'encrypted_collaboration_history_unsupported',
      },
    });
  });
});
