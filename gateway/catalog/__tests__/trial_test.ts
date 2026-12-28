import { expect, test } from 'vitest';

import { modelTrialKind } from '../src/index.ts';
import type { UpstreamModel } from '@floway-dev/upstream';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';

const imagesOnly: Partial<UpstreamModel> = { generation: { modalities: { input: ['text'], output: ['image'] } } };

test.each<[string, Partial<UpstreamModel>, ReturnType<typeof modelTrialKind>]>([
  ['text over any chat endpoint', { endpoints: { geminiGenerateContent: {} } }, 'chat'],
  ['text and images', { endpoints: { openaiResponses: {}, openaiImagesGenerations: {} } }, 'chat'],
  ['images over the Gemini endpoint', { endpoints: { geminiGenerateContent: {} }, ...imagesOnly }, 'image'],
  ['images', { endpoints: { openaiImagesGenerations: {} } }, 'image'],
  ['edits of images only', { endpoints: { openaiImagesEdits: {} } }, null],
  ['completions only', { endpoints: { openaiCompletions: {} } }, 'completion'],
  ['decisions', { kind: 'decision', endpoints: { decision: {} } }, 'decision'],
  ['an endpoint of another kind', { kind: 'rerank', endpoints: { openaiEmbeddings: {} } }, null],
])('a model of %s', (_, model, kind) => {
  expect(modelTrialKind(stubUpstreamModel({ kind: 'generation', ...model }))).toBe(kind);
});
