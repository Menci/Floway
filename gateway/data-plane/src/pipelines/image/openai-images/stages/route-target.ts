import {
  translatedResponseEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import { localApiError } from '../../../common/lib/openai-errors.ts';
import {
  executeImageStreamTranslation,
  IMAGE_EDIT_TARGET_PREFERENCE,
  IMAGE_GENERATION_TARGET_PREFERENCE,
  imageTargetPicker,
} from '../../common/index.ts';
import { resolveOpenAIImagesEditsSourcesToInline } from '../lib/edit-images.ts';
import {
  defineBranch,
  required,
  service,
  type StageScope,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  type OpenAIErrorBodyEx,
  type TextValue,
} from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  openaiImagesProtocolFrameToSSEFrame,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesGenerationsPayload,
  type OpenAIImagesStreamEvent,
  type OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import type { TranslateInputError, TranslateTrip } from '@floway-dev/translate';
import {
  preflightOpenAIImagesEditsForGeminiGenerateContent,
  routeOpenAIImagesEditsViaGeminiGenerateContent,
  routeOpenAIImagesGenerationsViaGeminiGenerateContent,
} from '@floway-dev/translate/images';
import {
  abortedError,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const openaiImagesGenerationsTargetPicker = imageTargetPicker(
  'openaiImagesGenerations',
  IMAGE_GENERATION_TARGET_PREFERENCE,
);

export const openaiImagesEditsTargetPicker = imageTargetPicker(
  'openaiImagesEdits',
  IMAGE_EDIT_TARGET_PREFERENCE,
);

const renderOpenAIInputError = (failure: TranslateInputError) =>
  localApiError(400, failure.message, {
    ...(failure.param !== undefined ? { param: failure.param } : {}),
    ...(failure.code !== undefined ? { code: failure.code } : {}),
  });

const wrapOpenAIImagesEvent = (event: OpenAIImagesStreamEvent): OpenAIImagesStreamItem => ({
  event,
  frame: openaiImagesProtocolFrameToSSEFrame(eventFrame(event))!,
});

const dispatchImageTripViaGemini = async <
  TTargetRes extends { readonly response: ProtocolOperationResult<'geminiGenerateContent'> },
>(
  scope: StageScope<GatewayServices>,
  trip: TranslateTrip<
    GeminiGenerateContentPayload<TextValue>,
    OpenAIImagesStreamEvent,
    GeminiGenerateContentStreamEvent
  >,
  callTarget: (payload: GeminiGenerateContentPayload<TextValue>) => Promise<TTargetRes>,
) => {
  const targetRes = await callTarget(trip.target);
  return {
    ...targetRes,
    ...executeImageStreamTranslation<
      never,
      GeminiGenerateContentStreamEvent,
      GeminiGenerateContentStreamEvent,
      OpenAIImagesStreamEvent,
      OpenAIImagesStreamItem,
      OpenAIErrorBodyEx
    >(scope, {
      targetApi: 'geminiGenerateContent',
      trip,
      targetResponse: targetRes.response,
      unwrapTargetEvent: event => event,
      wrapSourceEvent: wrapOpenAIImagesEvent,
    }),
  };
};

export const routeOpenAIImagesGenerationsTargetStage = defineBranch({
  name: 'gateway:openai-images-generations:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<OpenAIImagesGenerationsPayload>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiImagesGenerations'>>(),
  },
  to: {
    self: {},
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<GeminiGenerateContentPayload<TextValue>>(),
        },
      },
      response: translatedResponseEdge<'openaiImagesGenerations', 'geminiGenerateContent'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = openaiImagesGenerationsTargetPicker.pick(req.model);
    if (targetApi === 'openaiImagesGenerations') {
      return await scope.to.self(req);
    }

    const trip = routeOpenAIImagesGenerationsViaGeminiGenerateContent(req.payload);
    if (trip.type === 'input-error') {
      return { response: renderOpenAIInputError(trip) };
    }
    return await dispatchImageTripViaGemini(
      scope,
      trip,
      payload => scope.to.geminiGenerateContent({ ...req, payload }),
    );
  },
});

export const routeOpenAIImagesEditsTargetStage = defineBranch({
  name: 'gateway:openai-images-edits:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<OpenAIImagesEditsRequest>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiImagesEdits'>>(),
  },
  to: {
    self: {},
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<GeminiGenerateContentPayload<TextValue>>(),
        },
      },
      response: translatedResponseEdge<'openaiImagesEdits', 'geminiGenerateContent'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = openaiImagesEditsTargetPicker.pick(req.model);
    if (targetApi === 'openaiImagesEdits') {
      return await scope.to.self(req);
    }

    // Reject static Gemini incompatibilities (mask, n > 1, response_format=url)
    // before spending I/O fetching external reference images.
    const preflightError = preflightOpenAIImagesEditsForGeminiGenerateContent(req.payload);
    if (preflightError !== null) {
      return { response: renderOpenAIInputError(preflightError) };
    }

    const resolved = await resolveOpenAIImagesEditsSourcesToInline(
      req.payload.images,
      scope.services,
      scope.signal,
    );
    if (resolved.type === 'aborted') {
      return { response: abortedError(scope.signal) };
    }
    if (resolved.type === 'input-error') {
      return { response: renderOpenAIInputError(resolved) };
    }

    const trip = routeOpenAIImagesEditsViaGeminiGenerateContent(req.payload, resolved.images);
    if (trip.type === 'input-error') {
      return { response: renderOpenAIInputError(trip) };
    }
    return await dispatchImageTripViaGemini(
      scope,
      trip,
      payload => scope.to.geminiGenerateContent({ ...req, payload }),
    );
  },
});
