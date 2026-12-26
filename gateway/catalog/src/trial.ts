import { hasChatEndpoint, modelSupportsImageOutput, modelSupportsTextOutput, type UpstreamModel } from '@floway-dev/upstream-shared';

// What a model is asked for when it is tried. `image` makes a real image, which
// costs more than the others.
export type ModelTrialKind = 'chat' | 'completion' | 'image' | 'embedding' | 'rerank' | 'transcription' | 'decision';

export interface ModelTrial {
  readonly ok: boolean;
  // Status of the response, null when there was none.
  readonly status: number | null;
  // Until the first output of a chat, and all of any other response.
  readonly durationMs: number;
  readonly error: string | null;
}

// Null for a model that is served by nothing we know a small request for, such
// as one that only edits images.
export const modelTrialKind = (model: UpstreamModel): ModelTrialKind | null => {
  const { endpoints } = model;
  switch (model.kind) {
  case 'generation':
    if (modelSupportsTextOutput(model) && hasChatEndpoint(endpoints)) return 'chat';
    if (endpoints.openaiImagesGenerations !== undefined) return 'image';
    if (endpoints.geminiGenerateContent !== undefined && modelSupportsImageOutput(model)) return 'image';
    return endpoints.openaiCompletions !== undefined ? 'completion' : null;
  case 'embedding':
    return endpoints.openaiEmbeddings !== undefined ? 'embedding' : null;
  case 'rerank':
    return endpoints.rerank !== undefined ? 'rerank' : null;
  case 'transcription':
    return endpoints.openaiAudioTranscriptions !== undefined ? 'transcription' : null;
  case 'decision':
    return endpoints.decision !== undefined ? 'decision' : null;
  }
};
