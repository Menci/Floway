import { expect, test } from 'vitest';

import { serviceAccountKeyPair, userCredentials, vertexRecord } from './fixtures.ts';
import { assertVertexUpstreamRecord, validateVertexManualModels } from '../src/config.ts';

test('a blank project falls back to the project the credentials name', async () => {
  const user = assertVertexUpstreamRecord(vertexRecord({ projectId: '  ', location: 'global', credentials: userCredentials() }));
  expect(user.config.projectId).toBe('quota-project');

  const { credentials } = await serviceAccountKeyPair();
  const serviceAccount = assertVertexUpstreamRecord(vertexRecord({ location: 'us-east5', credentials }));
  expect(serviceAccount.config.projectId).toBe('sa-project');

  const explicit = assertVertexUpstreamRecord(vertexRecord({ projectId: 'example.com:billing-prod', location: 'eu', credentials }));
  expect(explicit.config).toEqual({ projectId: 'example.com:billing-prod', location: 'eu', credentials: credentials.trim() });
});

test('the stored config keeps only its own fields', () => {
  const credentials = userCredentials();
  const { config } = assertVertexUpstreamRecord(vertexRecord({ projectId: 'my-project', location: 'global', credentials, credentialsSet: true }));
  expect(Object.keys(config).toSorted()).toEqual(['credentials', 'location', 'projectId']);
});

test('malformed configs are refused with the field at fault', () => {
  const credentials = userCredentials({ quota_project_id: undefined });
  expect(() => assertVertexUpstreamRecord(vertexRecord({ location: 'global', credentials })))
    .toThrow('projectId is required when the credentials name no project');
  expect(() => assertVertexUpstreamRecord(vertexRecord({ projectId: 'my-project', location: 'global' })))
    .toThrow('credentials is required');
  expect(() => assertVertexUpstreamRecord(vertexRecord({ projectId: 'my-project', credentials })))
    .toThrow('location is required');
  expect(() => assertVertexUpstreamRecord(vertexRecord({ projectId: 'my-project', location: 'evil.example.com/', credentials })))
    .toThrow('is not a Vertex AI location');
  expect(() => assertVertexUpstreamRecord(vertexRecord({ projectId: 'My Project', location: 'global', credentials })))
    .toThrow('is not a Google Cloud project id');
  expect(() => assertVertexUpstreamRecord({ ...vertexRecord({}), kind: 'azure' }))
    .toThrow('Expected vertex upstream record, got azure');
});

test('manual models are limited to the surfaces Vertex serves', () => {
  expect(validateVertexManualModels([
    { upstreamModelId: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {}, openaiChatCompletions: {} } },
    { upstreamModelId: 'claude-sonnet-4-5@20250929', endpoints: { anthropicMessages: {} } },
  ]).map(model => model.upstreamModelId)).toEqual(['gemini-2.5-pro', 'claude-sonnet-4-5@20250929']);

  expect(() => validateVertexManualModels([])).toThrow('models must be a non-empty array');
  expect(() => validateVertexManualModels([{ upstreamModelId: 'gemini-2.5-pro', endpoints: { openaiResponses: {} } }]))
    .toThrow('model gemini-2.5-pro declares openaiResponses; Vertex AI serves only geminiGenerateContent, anthropicMessages, openaiChatCompletions');
  expect(() => validateVertexManualModels([{ upstreamModelId: 'text-embedding-005', endpoints: { openaiEmbeddings: {} } }]))
    .toThrow('declares openaiEmbeddings');
  expect(() => validateVertexManualModels([{ upstreamModelId: 'google/gemini-2.5-pro', endpoints: { anthropicMessages: {} } }]))
    .toThrow('Vertex model google/gemini-2.5-pro is published by google, not anthropic');
  expect(() => validateVertexManualModels([{ kind: 'rerank', upstreamModelId: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }]))
    .toThrow('has kind rerank; Vertex AI serves only chat models');
  expect(() => validateVertexManualModels([{ upstreamModelId: 'google/', endpoints: { geminiGenerateContent: {} } }]))
    .toThrow('must be a bare model id or publisher/model');
  expect(() => validateVertexManualModels([{ upstreamModelId: '/gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }]))
    .toThrow('must be a bare model id or publisher/model');
  expect(() => validateVertexManualModels([{ upstreamModelId: 'a/b/c', endpoints: { geminiGenerateContent: {} } }]))
    .toThrow('must be a bare model id or publisher/model');
  expect(validateVertexManualModels([{ upstreamModelId: 'anthropic/claude-haiku-4-5@20251001', endpoints: { anthropicMessages: {} } }]))
    .toHaveLength(1);
});
