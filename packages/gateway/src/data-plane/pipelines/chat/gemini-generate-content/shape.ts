import { geminiGenerateContentFacts } from './encode-http.ts';
import { tokenUsageFromBillableUsage } from '../../../shared/telemetry/usage.ts';
import {
  createComputeUsageStage,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
} from '../../common/index.ts';
import {
  applyRulesToGeminiGenerateContent,
  chatTargetPicker,
  createStreamCompletenessStage,
  defineAffinityRequest,
  incompatibleReasoningParts,
  projectOptionalAffinityBlob,
  type AffinityCodec,
  type AffinityRequestAnalysis,
  type DecodedAffinityBlob,
} from '../common/index.ts';
import {
  ok,
  required,
  type ManagedStream,
  type Result,
} from '@floway-dev/pipeline';
import type { BillableUsage } from '@floway-dev/protocols/common';
import {
  billableUsageFromGeminiGenerateContentEvent,
  createGeminiGenerateContentCandidateCompletion,
  GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  isGeminiGenerateContentErrorEvent,
  isGeminiGenerateContentTerminalEvent,
  type GeminiGenerateContentContent,
  type GeminiGenerateContentPart,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentStreamEvent,
  type GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';
import type { StreamWrapperScope, UpstreamStreamError } from '@floway-dev/upstream';

export const geminiGenerateContentGenerateTarget = chatTargetPicker([
  'geminiGenerateContent',
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
]);

// ── Affinity ingress ──────────────────────────────────────────────────────────

interface GeminiGenerateContentBlobLocation {
  readonly contentIndex: number;
  readonly partIndex: number;
  readonly decoded: DecodedAffinityBlob;
}

const hasPartContent = (part: GeminiGenerateContentPart): boolean => {
  const { text, thought: _thought, thoughtSignature: _signature, ...data } = part;
  return (typeof text === 'string' && text.length > 0) || Object.keys(data).length > 0;
};

export const analyzeGeminiGenerateContentAffinity = async (
  payload: GeminiGenerateContentPayload,
  codec: AffinityCodec,
): Promise<AffinityRequestAnalysis<GeminiGenerateContentPayload>> => {
  const locations: GeminiGenerateContentBlobLocation[] = [];
  for (const [contentIndex, content] of (payload.contents ?? []).entries()) {
    if (content.role !== 'model') continue;
    for (const [partIndex, part] of (content.parts ?? []).entries()) {
      if (typeof part.thoughtSignature !== 'string' || part.thoughtSignature === '') continue;
      locations.push({
        contentIndex,
        partIndex,
        decoded: await codec.unwrap(part.thoughtSignature, 'gemini-generate-content.part.thoughtSignature'),
      });
    }
  }

  if (locations.length === 0) {
    return defineAffinityRequest([], () => ({
      kind: 'accepted',
      degrades: false,
      preferred: true,
      materialize: () => payload,
    }));
  }

  const locationsByContent = Map.groupBy(locations, location => location.contentIndex);
  return defineAffinityRequest([], candidate => {
    const contents = [...locationsByContent].map(([contentIndex, contentLocations]) => {
      const projections = new Map(
        contentLocations.map(({ partIndex, decoded }) => [partIndex, projectOptionalAffinityBlob(decoded, candidate)]),
      );
      const dropped = incompatibleReasoningParts(
        payload.contents[contentIndex]!.parts!,
        projections,
        part => part.thought === true && part.functionCall === undefined && part.functionResponse === undefined,
      );
      return { contentIndex, projections, dropped };
    });
    const contentPlan = new Map(contents.map(entry => [entry.contentIndex, entry]));
    const projections = contents.flatMap(content => [...content.projections.values()]);

    return {
      kind: 'accepted',
      degrades: contents.some(content => content.dropped.size > 0)
        || projections.some(projection => projection.kind === 'remove' && projection.degrades),
      preferred: projections.every(projection => projection.preferred),
      materialize: () => {
        const nextContents: GeminiGenerateContentContent[] = [];
        for (const [contentIndex, content] of payload.contents.entries()) {
          const plan = contentPlan.get(contentIndex);
          if (plan === undefined || content.parts === undefined) {
            nextContents.push(content);
            continue;
          }
          const nextParts = content.parts.flatMap((part, partIndex) => {
            if (plan.dropped.has(partIndex)) return [];
            const projection = plan.projections.get(partIndex);
            if (projection === undefined) return [part];
            if (projection.kind === 'preserve') return [{ ...part, thoughtSignature: projection.value }];
            const { thoughtSignature: _signature, ...replacement } = part;
            return hasPartContent(replacement) ? [replacement] : [];
          });
          if (nextParts.length > 0) {
            nextContents.push({ ...content, parts: nextParts });
          }
        }
        return { ...payload, contents: nextContents };
      },
    };
  });
};

// ── Immutable translated-target payload cleanups ──────────────────────────────

const stripUnsupportedPartFieldsFromParts = (
  parts: readonly GeminiGenerateContentPart[],
): GeminiGenerateContentPart[] => {
  const out: GeminiGenerateContentPart[] = [];
  for (const part of parts) {
    if (
      part.fileData === undefined
      && part.executableCode === undefined
      && part.codeExecutionResult === undefined
    ) {
      out.push(part);
      continue;
    }
    const {
      fileData: _fileData,
      executableCode: _executableCode,
      codeExecutionResult: _codeExecutionResult,
      ...remaining
    } = part;
    if (Object.keys(remaining).length > 0) {
      out.push(remaining as GeminiGenerateContentPart);
    }
  }
  return out;
};

export const stripUnsupportedPartFieldsFromPayload = (
  payload: GeminiGenerateContentPayload,
): GeminiGenerateContentPayload => {
  let contentsChanged = false;
  const contents = payload.contents.map(content => {
    if (content.parts === undefined) return content;
    const stripped = stripUnsupportedPartFieldsFromParts(content.parts);
    const same = stripped.length === content.parts.length
      && stripped.every((part, idx) => part === content.parts![idx]);
    if (same) return content;
    contentsChanged = true;
    return { ...content, parts: stripped };
  });

  let systemInstruction = payload.systemInstruction;
  if (systemInstruction?.parts !== undefined) {
    const stripped = stripUnsupportedPartFieldsFromParts(systemInstruction.parts);
    const same = stripped.length === systemInstruction.parts.length
      && stripped.every((part, idx) => part === systemInstruction!.parts![idx]);
    if (!same) {
      systemInstruction = { ...systemInstruction, parts: stripped };
    }
  }

  if (!contentsChanged && systemInstruction === payload.systemInstruction) return payload;
  return {
    ...payload,
    ...(contentsChanged ? { contents } : {}),
    ...(systemInstruction !== undefined ? { systemInstruction } : {}),
  };
};

const stripUnsupportedToolCapabilities = (
  tool: GeminiGenerateContentToolGroup,
): GeminiGenerateContentToolGroup | null => {
  if (!tool.functionDeclarations || tool.functionDeclarations.length === 0) return null;
  if (
    tool.googleSearch === undefined
    && tool.googleSearchRetrieval === undefined
    && tool.codeExecution === undefined
    && tool.computerUse === undefined
    && tool.urlContext === undefined
    && tool.fileSearch === undefined
    && tool.mcpServers === undefined
    && tool.googleMaps === undefined
  ) {
    return tool;
  }
  const {
    googleSearch: _googleSearch,
    googleSearchRetrieval: _googleSearchRetrieval,
    codeExecution: _codeExecution,
    computerUse: _computerUse,
    urlContext: _urlContext,
    fileSearch: _fileSearch,
    mcpServers: _mcpServers,
    googleMaps: _googleMaps,
    ...remaining
  } = tool;
  return remaining;
};

export const stripUnsupportedToolsFromPayload = (
  payload: GeminiGenerateContentPayload,
): GeminiGenerateContentPayload => {
  if (payload.tools === undefined) return payload;
  const tools = payload.tools.flatMap(tool => {
    const cleaned = stripUnsupportedToolCapabilities(tool);
    return cleaned === null ? [] : [cleaned];
  });
  if (tools.length === 0) {
    const { tools: _tools, ...rest } = payload;
    return rest;
  }
  const same = tools.length === payload.tools.length
    && tools.every((tool, idx) => tool === payload.tools![idx]);
  return same ? payload : { ...payload, tools };
};

export const stripSafetySettingsFromPayload = (
  payload: GeminiGenerateContentPayload,
): GeminiGenerateContentPayload => {
  if (payload.safetySettings === undefined) return payload;
  const { safetySettings: _safetySettings, ...rest } = payload;
  return rest;
};

export const shapeGeminiTranslatedPayload = (
  payload: GeminiGenerateContentPayload,
): GeminiGenerateContentPayload =>
  stripSafetySettingsFromPayload(
    stripUnsupportedToolsFromPayload(
      stripUnsupportedPartFieldsFromPayload(payload),
    ),
  );

// ── Thought-part suppression on translated targets ────────────────────────────

const hasEventPayload = (event: GeminiGenerateContentStreamEvent): boolean => {
  if (isGeminiGenerateContentErrorEvent(event)) return true;
  return (event.candidates?.length ?? 0) > 0
    || event.usageMetadata !== undefined
    || event.modelVersion !== undefined
    || event.responseId !== undefined
    || event.promptFeedback !== undefined
    || event.modelStatus !== undefined;
};

export const suppressThoughtPartsStream = (
  scope: StreamWrapperScope,
  source: ManagedStream<GeminiGenerateContentStreamEvent, UpstreamStreamError>,
): ManagedStream<GeminiGenerateContentStreamEvent, UpstreamStreamError> =>
  scope.wrapStream(source, cursor => (async function* (): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, UpstreamStreamError>> {
    try {
      for await (const item of cursor) {
        if (!item.ok) {
          yield item;
          return;
        }
        if (isGeminiGenerateContentErrorEvent(item.value)) {
          yield item;
          continue;
        }

        const candidates = item.value.candidates?.flatMap(candidate => {
          if (candidate.content?.parts === undefined) return [candidate];
          const parts = candidate.content.parts.filter(part => part.thought !== true);
          if (parts.length === 0 && candidate.finishReason === undefined) return [];
          return [{ ...candidate, content: { ...candidate.content, parts } }];
        });

        const nextEvent: GeminiGenerateContentStreamEvent = {
          ...item.value,
          ...(candidates !== undefined ? { candidates } : {}),
        };
        if (hasEventPayload(nextEvent)) yield ok(nextEvent);
      }
    } finally {
      cursor.discard();
    }
  })());

export const geminiGenerateContentShapeBodyStage = geminiGenerateContentFacts.defineStage({
  name: 'gemini-generate-content:shape-body',
  through: {
    request: {
      needs: {
        model: required,
        payload: required,
      },
      provides: {
        payload: required,
      },
    },
    response: {
      needs: { outcome: required },
      provides: { outcome: required },
    },
  },
  execute: async (facts, scope) => {
    const targetApi = geminiGenerateContentGenerateTarget.pick(facts.model.endpoints);
    if (targetApi === 'geminiGenerateContent') {
      return await scope.next(facts);
    }

    const includeThoughts = facts.payload.generationConfig?.thinkingConfig?.includeThoughts === true;
    const cleaned = shapeGeminiTranslatedPayload(facts.payload);
    const answer = await scope.next(cleaned === facts.payload ? facts : { ...facts, payload: cleaned });

    if (answer.outcome.kind !== 'stream' || includeThoughts) {
      return answer;
    }

    return {
      ...answer,
      outcome: {
        kind: 'stream',
        stream: suppressThoughtPartsStream(scope, answer.outcome.stream),
      },
    };
  },
});

export const geminiGenerateContentShapeEgressStage = geminiGenerateContentFacts.defineStage({
  name: 'gemini-generate-content:shape-egress',
  through: {
    request: {
      needs: {
        candidate: required,
        payload: required,
      },
      provides: {
        payload: required,
      },
    },
  },
  execute: async (facts, scope) => {
    if (facts.candidate.rules === undefined) return await scope.next(facts);
    const payload = applyRulesToGeminiGenerateContent(facts.payload, facts.candidate.rules);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});

// ── Usage metering & stream completeness ──────────────────────────────────────

export const geminiGenerateContentComputeUsageStage = createComputeUsageStage<'geminiGenerateContent'>({
  name: 'gemini-generate-content:compute-usage',
  createStreamAccumulator: ctx => {
    let latestBillable: BillableUsage | null = null;
    return {
      observe: event => {
        const reported = billableUsageFromGeminiGenerateContentEvent(event);
        if (reported !== null) latestBillable = reported;
      },
      finish: ({ completedNormally }) => {
        if (latestBillable !== null) {
          return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(latestBillable))];
        }
        return completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : [];
      },
    };
  },
});

export const geminiGenerateContentStreamCompletenessStage = createStreamCompletenessStage<'geminiGenerateContent'>({
  name: 'gemini-generate-content:stream-completeness',
  missingTerminalMessage: GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  createTracker: () => {
    const completion = createGeminiGenerateContentCandidateCompletion();
    let sawTerminal = false;
    return {
      observe: event => {
        if (isGeminiGenerateContentTerminalEvent(event)) {
          sawTerminal = true;
        } else {
          completion.observe(event);
        }
      },
      isComplete: () => sawTerminal || completion.isComplete(),
    };
  },
});
