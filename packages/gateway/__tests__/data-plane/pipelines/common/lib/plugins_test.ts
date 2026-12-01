import { afterEach, expect, test } from 'vitest';

import {
  findMountedUpstreamPlugin,
  getUpstreamPlugins,
  initUpstreamPlugins,
  operationTargetsFor,
  pluginsByKind,
} from '../../../../../src/data-plane/pipelines/common/lib/plugins.ts';
import { emptyFlagDefaults } from '../helpers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  upstreamFactsFor,
  type UpstreamKind,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPlugin,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const stubPlugin = (
  kind: UpstreamKind,
  pipelines: UpstreamPlugin['pipelines'] = {},
): UpstreamPlugin => ({
  kind,
  defaultFlags: emptyFlagDefaults,
  getModels: async () => [],
  runScheduledTask: async () => {},
  pipelines,
});

afterEach(() => {
  initUpstreamPlugins([]);
});

test('pluginsByKind rejects duplicate upstream kinds', () => {
  expect(() => pluginsByKind([stubPlugin('custom'), stubPlugin('custom')])).toThrow(
    'Duplicate upstream plugin kind "custom"',
  );
});

test('initUpstreamPlugins stores a frozen snapshot and supports lookup by kind', () => {
  const custom = stubPlugin('custom');
  const azure = stubPlugin('azure');
  initUpstreamPlugins([custom, azure]);

  const plugins = getUpstreamPlugins();
  expect(Object.isFrozen(plugins)).toBe(true);
  expect(plugins).toEqual([custom, azure]);
  expect(findMountedUpstreamPlugin('custom')).toBe(custom);
  expect(findMountedUpstreamPlugin('azure')).toBe(azure);
  expect(findMountedUpstreamPlugin('copilot')).toBeUndefined();
});

test('operationTargetsFor extracts homogeneous per-kind pipelines for the requested operation', () => {
  const space = upstreamFactsFor<'openaiEmbeddings'>();
  const embedStage = space.defineStage({
    name: 'stub-embed',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usageModelKey: optional<string>(),
      },
    },
    async execute() {
      return {
        http: null,
        outcome: { kind: 'error', source: 'local', error: 'unimplemented' },
      };
    },
  });
  const embedPipeline = space.compose('stub.embed', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      usageModelKey: optional<string>(),
    },
    stages: [],
    ending: embedStage,
  });
  const custom = stubPlugin('custom', { openaiEmbeddings: embedPipeline });
  const azure = stubPlugin('azure', {});

  const targets = operationTargetsFor([custom, azure], 'openaiEmbeddings');
  expect(Object.isFrozen(targets)).toBe(true);
  expect(Object.keys(targets)).toEqual(['custom']);
  expect(targets.custom).toBe(custom.pipelines.openaiEmbeddings);
});
