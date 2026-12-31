import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const ACME_REQUEST_GUARD_PLUGIN_ID = 'acme.request-guard';

export const ACME_REQUEST_GUARD_HEADERS = {
  block: 'x-acme-block',
  traceId: 'x-acme-trace-id',
  preferUpstream: 'x-acme-prefer-upstream',
  selectedUpstream: 'x-acme-selected-upstream',
  attemptTag: 'x-acme-attempt-tag',
} as const;

const ACME_REQUEST_GUARD_FILES: Readonly<Record<string, string>> = {
  'floway.plugin.ts': `import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';

import { PLUGIN_ID, STAGE_IDS, TARGET_ROUTES } from './src/server/constants.ts';

export default defineFlowayPlugin({
  id: PLUGIN_ID,
  name: 'Acme Request Guard',
  version: '0.1.0',
  description: 'Blocks flagged requests, prioritizes upstreams, and tags routed attempts.',
  contributions: {
    pipelineStages: [
      {
        id: STAGE_IDS.bodyGuard,
        anchor: 'before-read-body',
        routes: TARGET_ROUTES,
        order: 0,
      },
      {
        id: STAGE_IDS.tagRequest,
        anchor: 'after-parse',
        routes: TARGET_ROUTES,
        order: 0,
      },
      {
        id: STAGE_IDS.preferCandidate,
        anchor: 'after-routing',
        routes: TARGET_ROUTES,
        order: 0,
      },
      {
        id: STAGE_IDS.injectHeader,
        anchor: 'per-attempt',
        routes: TARGET_ROUTES,
        order: 0,
      },
    ],
  },
  server: {
    entry: './src/server/index.ts',
  },
});
`,
  'src/server/constants.ts': `export const PLUGIN_ID = 'acme.request-guard';

export const STAGE_IDS = {
  bodyGuard: \`\${PLUGIN_ID}:body-guard\`,
  tagRequest: \`\${PLUGIN_ID}:tag-request\`,
  preferCandidate: \`\${PLUGIN_ID}:prefer-candidate\`,
  injectHeader: \`\${PLUGIN_ID}:inject-header\`,
} as const;

export const TARGET_ROUTES = [
  'openaiChatCompletions',
  'geminiGenerateContent',
] as const;

export const HEADERS = {
  block: 'x-acme-block',
  traceId: 'x-acme-trace-id',
  preferUpstream: 'x-acme-prefer-upstream',
  selectedUpstream: 'x-acme-selected-upstream',
  attemptTag: 'x-acme-attempt-tag',
} as const;
`,
  'src/server/state.ts': `import type { GatewayAuth } from '@floway-dev/gateway-data-plane/pipeline-stages';

export interface GuardRequestState {
  traceId?: string;
  attemptTag?: string;
}

const guardStateByAuth = new WeakMap<GatewayAuth, GuardRequestState>();

export const getGuardState = (auth: GatewayAuth): GuardRequestState => {
  let state = guardStateByAuth.get(auth);
  if (state === undefined) {
    state = {};
    guardStateByAuth.set(auth, state);
  }
  return state;
};
`,
  'src/server/index.ts': `import type { ServerPluginContext } from '@floway-dev/plugin-sdk';

import { STAGE_IDS } from './constants.ts';
import { bodyGuardStep } from './stages/body-guard.ts';
import { injectHeaderStep } from './stages/inject-header.ts';
import { preferCandidateStep } from './stages/prefer-candidate.ts';
import { tagRequestStep } from './stages/tag-request.ts';

export const setup = (ctx: ServerPluginContext): void => {
  ctx.registerPipelineStage(STAGE_IDS.bodyGuard, bodyGuardStep);
  ctx.registerPipelineStage(STAGE_IDS.tagRequest, tagRequestStep);
  ctx.registerPipelineStage(STAGE_IDS.preferCandidate, preferCandidateStep);
  ctx.registerPipelineStage(STAGE_IDS.injectHeader, injectHeaderStep);
};
`,
  'src/server/stages/body-guard.ts': `import {
  gatewayHttpError,
  withInboundHttpResponseHeaders,
  type GatewayRequest,
  type GatewayServices,
  type InboundHttpResponseValue,
} from '@floway-dev/gateway-data-plane/pipeline-stages';
import {
  defineStep,
  getHeader,
  required,
  service,
  setHeader,
} from '@floway-dev/pipeline';

import { HEADERS, STAGE_IDS } from '../constants.ts';
import { getGuardState } from '../state.ts';

export const bodyGuardStep = defineStep({
  name: STAGE_IDS.bodyGuard,
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.headers': required<GatewayRequest['inbound.http.headers']>(),
      'inbound.http.raw': required<GatewayRequest['inbound.http.raw']>(),
    },
  },
  response: {
    needs: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
    provides: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
  },
  shortCircuit: {
    'inbound.http.response': required<InboundHttpResponseValue>(),
  },
  execute: async (req, scope) => {
    if (getHeader(req['inbound.http.headers'], HEADERS.block)?.trim().toLowerCase() === 'true') {
      if (req['inbound.http.raw'] !== null) scope.discard(req['inbound.http.raw']);
      scope.log.info('Blocked request via x-acme-block header');
      return {
        'inbound.http.response': gatewayHttpError(
          403,
          'Request blocked by acme.request-guard policy.',
        ),
      };
    }

    const res = await scope.next(req);
    const { attemptTag } = getGuardState(scope.services.auth);
    if (attemptTag === undefined) {
      return res;
    }

    const current = res['inbound.http.response'];
    return {
      ...res,
      'inbound.http.response': withInboundHttpResponseHeaders(
        current,
        setHeader(current.head.headers, HEADERS.attemptTag, attemptTag),
      ),
    };
  },
});
`,
  'src/server/stages/tag-request.ts': `import type {
  GatewayRequest,
  GatewayServices,
} from '@floway-dev/gateway-data-plane/pipeline-stages';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, getHeader, required, service } from '@floway-dev/pipeline';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

import { HEADERS, STAGE_IDS } from '../constants.ts';
import { getGuardState } from '../state.ts';

type GuardedPayload =
  | OpenAIChatCompletionsPayloadEx<TextValue>
  | GeminiGenerateContentPayload<TextValue>;

export const tagRequestStep = defineStep({
  name: STAGE_IDS.tagRequest,
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.headers': required<GatewayRequest['inbound.http.headers']>(),
      modelId: required<GatewayRequest['modelId']>(),
      payload: required<GuardedPayload>(),
    },
  },
  execute: async (req, scope) => {
    const traceId = getHeader(req['inbound.http.headers'], HEADERS.traceId)?.trim()
      || \`acme-\${crypto.randomUUID()}\`;
    getGuardState(scope.services.auth).traceId = traceId;

    scope.log.debug('Tagged parsed request', {
      modelId: req.modelId,
      traceId,
    });

    return await scope.next(req);
  },
});
`,
  'src/server/stages/prefer-candidate.ts': `import type {
  GatewayModelCandidate,
  GatewayRequest,
  GatewayServices,
} from '@floway-dev/gateway-data-plane/pipeline-stages';
import { defineStep, getHeader, required, service } from '@floway-dev/pipeline';

import { HEADERS, STAGE_IDS } from '../constants.ts';
import { getGuardState } from '../state.ts';

const promotePreferredCandidate = (
  candidates: readonly GatewayModelCandidate[],
  preferred: string,
): readonly GatewayModelCandidate[] | null => {
  const matchIndex = candidates.findIndex(c => c.upstream.id === preferred);
  if (matchIndex <= 0) {
    return null;
  }

  const chosen = candidates[matchIndex]!;
  return [
    chosen,
    ...candidates.slice(0, matchIndex),
    ...candidates.slice(matchIndex + 1),
  ];
};

export const preferCandidateStep = defineStep({
  name: STAGE_IDS.preferCandidate,
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.headers': required<GatewayRequest['inbound.http.headers']>(),
      candidates: required<GatewayRequest['candidates']>(),
    },
    provides: {
      candidates: required<GatewayRequest['candidates']>(),
    },
  },
  execute: async (req, scope) => {
    const preferred = getHeader(req['inbound.http.headers'], HEADERS.preferUpstream)?.trim();
    if (!preferred) {
      return await scope.next(req);
    }

    const reordered = promotePreferredCandidate(req.candidates, preferred);
    if (reordered === null) {
      return await scope.next(req);
    }

    scope.log.debug('Promoted preferred upstream candidate', {
      traceId: getGuardState(scope.services.auth).traceId,
      preferred,
      selectedUpstreamId: reordered[0]!.upstream.id,
      candidateCount: reordered.length,
    });

    return await scope.next({
      ...req,
      candidates: reordered,
    });
  },
});
`,
  'src/server/stages/inject-header.ts': `import type {
  GatewayRequest,
  GatewayServices,
} from '@floway-dev/gateway-data-plane/pipeline-stages';
import { defineStep, required, service, setHeader } from '@floway-dev/pipeline';

import { HEADERS, STAGE_IDS } from '../constants.ts';
import { getGuardState } from '../state.ts';

export const injectHeaderStep = defineStep({
  name: STAGE_IDS.injectHeader,
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.headers': required<GatewayRequest['inbound.http.headers']>(),
      candidate: required<GatewayRequest['candidate']>(),
    },
    provides: {
      'inbound.http.headers': required<GatewayRequest['inbound.http.headers']>(),
    },
  },
  execute: async (req, scope) => {
    const state = getGuardState(scope.services.auth);
    const traceId = state.traceId ?? 'unknown';
    const upstreamId = req.candidate.upstream.id;
    state.attemptTag = \`\${upstreamId};trace=\${traceId}\`;

    const nextHeaders = setHeader(
      setHeader(req['inbound.http.headers'], HEADERS.traceId, traceId),
      HEADERS.selectedUpstream,
      upstreamId,
    );

    return await scope.next({
      ...req,
      'inbound.http.headers': nextHeaders,
    });
  },
});
`,
};

export const writeAcmeRequestGuardPlugin = async (pluginDir: string): Promise<string> => {
  for (const [relPath, content] of Object.entries(ACME_REQUEST_GUARD_FILES)) {
    const targetPath = join(pluginDir, relPath);
    await mkdir(dirname(targetPath), { recursive: true });
    await writeFile(targetPath, content, 'utf8');
  }
  return join(pluginDir, 'floway.plugin.ts');
};
