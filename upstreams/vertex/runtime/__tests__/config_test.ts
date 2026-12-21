import { expect, test } from 'vitest';

import {
  assertVertexUpstreamRecord,
  parseVertexUpstreamSnapshot,
  validateVertexManualModels,
} from '../src/config.ts';
import { serviceAccountKeyPair, userCredentials, vertexRecord } from './fixtures.ts';
import { toUpstreamSnapshot } from '@floway-dev/upstream';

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

test('malformed configs are refused', () => {
  const credentials = userCredentials({ quota_project_id: undefined });
  expect(() => assertVertexUpstreamRecord(vertexRecord({ location: 'global', credentials }))).toThrow();
  expect(() => assertVertexUpstreamRecord(vertexRecord({ projectId: 'my-project', location: 'global' }))).toThrow();
  expect(() => assertVertexUpstreamRecord(vertexRecord({ projectId: 'my-project', credentials }))).toThrow();
  expect(() => assertVertexUpstreamRecord(vertexRecord({ projectId: 'my-project', location: 'evil.example.com/', credentials }))).toThrow();
  expect(() => assertVertexUpstreamRecord(vertexRecord({ projectId: 'My Project', location: 'global', credentials }))).toThrow();
  expect(() => assertVertexUpstreamRecord(vertexRecord({ projectId: null, location: 'global', credentials: userCredentials() }))).toThrow();
  expect(() => assertVertexUpstreamRecord({ ...vertexRecord({ projectId: 'my-project', location: 'global', credentials }), kind: 'azure' })).toThrow();
});

test('manual models are limited to the surfaces Vertex serves', () => {
  expect(validateVertexManualModels([
    { upstreamModelId: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {}, openaiChatCompletions: {} } },
    { upstreamModelId: 'claude-sonnet-4-5@20250929', endpoints: { anthropicMessages: {} } },
  ]).map(model => model.upstreamModelId)).toEqual(['gemini-2.5-pro', 'claude-sonnet-4-5@20250929']);

  expect(() => validateVertexManualModels([])).toThrow();
  expect(() => validateVertexManualModels([{ upstreamModelId: 'gemini-2.5-pro', endpoints: { openaiResponses: {} } }])).toThrow();
  expect(() => validateVertexManualModels([{ upstreamModelId: 'google/gemini-2.5-pro', endpoints: { anthropicMessages: {} } }])).toThrow();
  expect(() => validateVertexManualModels([{ kind: 'rerank', upstreamModelId: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }])).toThrow();
  expect(() => validateVertexManualModels([{ upstreamModelId: 'google/', endpoints: { geminiGenerateContent: {} } }])).toThrow();
  expect(() => validateVertexManualModels([{ upstreamModelId: '/gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }])).toThrow();
  expect(() => validateVertexManualModels([{ upstreamModelId: 'a/b/c', endpoints: { geminiGenerateContent: {} } }])).toThrow();
  expect(validateVertexManualModels([{ upstreamModelId: 'anthropic/claude-haiku-4-5@20251001', endpoints: { anthropicMessages: {} } }]))
    .toHaveLength(1);

  expect(validateVertexManualModels([{ upstreamModelId: 'gemini-decision-1', endpoints: { decision: {} } }])).toHaveLength(1);
  expect(() => validateVertexManualModels([{ upstreamModelId: 'google/gemini-decision-1', endpoints: { decision: {} } }])).toThrow();
  expect(() => validateVertexManualModels([{ upstreamModelId: 'gemini-decision-1', endpoints: { decision: {}, geminiGenerateContent: {} } }])).toThrow();
  expect(() => validateVertexManualModels([{ kind: 'generation', upstreamModelId: 'gemini-2.5-pro', endpoints: { decision: {} } }])).toThrow();
  expect(() => validateVertexManualModels([{
    upstreamModelId: 'gemini-decision-1',
    endpoints: { decision: {} },
    decisionTarget: { protocol: 'typesafe-systemone' },
  }])).toThrow();
});

test('parseVertexUpstreamSnapshot memoizes parsed config and credentials per snapshot instance', () => {
  const rec = vertexRecord({ projectId: 'my-project', location: 'global', credentials: userCredentials() });
  const firstSnapshot = toUpstreamSnapshot(rec);
  const secondSnapshot = toUpstreamSnapshot(rec);

  const first = parseVertexUpstreamSnapshot(firstSnapshot);
  expect(parseVertexUpstreamSnapshot(firstSnapshot)).toBe(first);
  expect(parseVertexUpstreamSnapshot(secondSnapshot)).not.toBe(first);
});
