import type { GoogleRpcErrorResponse } from '../common/error.ts';
import type { MaybeRaw, TextValue } from '@floway-dev/json-shared';

// Gemini Developer REST wire types plus shared Vertex AI GenerateContent extensions
// (such as `labels`, `googleSearch.excludeDomains`, and `groundingChunks[].web.domain`).
// https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta
// https://github.com/googleapis/js-genai/blob/ca5690c0999f499f69bb69ea6187ef29d26ddfef/src/types.ts

// Sentinel `thoughtSignature` documented by Google for migrated or synthetic
// `functionCall` parts in multi-turn conversations without a valid upstream
// signature (attached only to the first `functionCall` in each `model` turn).
// https://aistudio.google.com/docs/thought-signatures?generate-content=true
export const SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'skip_thought_signature_validator';

export interface GeminiGenerateContentPayload<TText extends TextValue = string> {
  contents: GeminiGenerateContentContent<TText>[];
  systemInstruction?: GeminiGenerateContentContent<TText>;
  tools?: GeminiGenerateContentToolGroup[];
  toolConfig?: GeminiGenerateContentToolConfig;
  generationConfig?: GeminiGenerateContentGenerationConfig;
  safetySettings?: GeminiGenerateContentSafetySetting[];
  cachedContent?: string;
  serviceTier?: string;
  labels?: Record<string, string>;
  store?: boolean;
}
export interface GeminiCountTokensPayload<TText extends TextValue = string> {
  contents?: GeminiGenerateContentContent<TText>[];
  generateContentRequest?: GeminiGenerateContentPayload<TText> & { model: string };
}
export interface GeminiGenerateContentContent<TText extends TextValue = string> { role?: 'user' | 'model' | (string & {}); parts?: GeminiGenerateContentPart<TText>[] }
export interface GeminiGenerateContentPartMetadata {
  thought?: boolean;
  thoughtSignature?: string;
  videoMetadata?: { startOffset?: string; endOffset?: string; fps?: MaybeRaw<number> };
  partMetadata?: Record<string, unknown>;
  mediaResolution?: { level?: string };
  mediaProcessing?: string;
  speechMetadata?: { speaker?: string; style?: string };
  audioTranscription?: { text: string; speakerLabel?: string; words?: { word: string; startOffset?: string; endOffset?: string }[] };
}
export interface GeminiGenerateContentFunctionCall { name: string; args?: Record<string, unknown>; id?: string }
export interface GeminiGenerateContentFunctionResponse<TText extends TextValue = string> { name: string; response: Record<string, unknown>; id?: string; parts?: GeminiGenerateContentFunctionResponsePart<TText>[]; willContinue?: boolean; scheduling?: string }
export interface GeminiGenerateContentFunctionResponseBlob<TText extends TextValue = string> { mimeType: string; data: TText; displayName?: string }
export interface GeminiGenerateContentFunctionResponsePart<TText extends TextValue = string> { inlineData: GeminiGenerateContentFunctionResponseBlob<TText> }
export interface GeminiGenerateContentBlob<TText extends TextValue = string> { mimeType: string; data: TText; displayName?: string }
export interface GeminiGenerateContentToolCall { toolType: string; id?: string; toolName?: string; args?: Record<string, unknown> }
export interface GeminiGenerateContentToolResponse { toolType: string; id?: string; response?: Record<string, unknown> }
export interface GeminiGenerateContentPartData<TText extends TextValue = string> {
  text?: TText;
  inlineData?: GeminiGenerateContentBlob<TText>;
  fileData?: { fileUri: TText; mimeType?: string; displayName?: string };
  functionCall?: GeminiGenerateContentFunctionCall;
  functionResponse?: GeminiGenerateContentFunctionResponse<TText>;
  executableCode?: { language: string; code: string; id?: string };
  codeExecutionResult?: { outcome: string; output?: string; id?: string };
  toolCall?: GeminiGenerateContentToolCall;
  toolResponse?: GeminiGenerateContentToolResponse;
}
// A Part may carry only metadata, including a standalone thoughtSignature.
// https://github.com/googleapis/js-genai/blob/ca5690c0999f499f69bb69ea6187ef29d26ddfef/test/unit/types_test.ts#L125-L140
export type GeminiGenerateContentPart<TText extends TextValue = string> = GeminiGenerateContentPartMetadata & (
  | { [Key in keyof GeminiGenerateContentPartData<TText>]-?: Required<Pick<GeminiGenerateContentPartData<TText>, Key>> & Partial<Record<Exclude<keyof GeminiGenerateContentPartData<TText>, Key>, never>> }[keyof GeminiGenerateContentPartData<TText>]
  | Partial<Record<keyof GeminiGenerateContentPartData<TText>, never>>
);
export interface GeminiGenerateContentSchema {
  type: string;
  format?: string; title?: string; description?: string; nullable?: boolean;
  enum?: string[]; properties?: Record<string, GeminiGenerateContentSchema>; items?: GeminiGenerateContentSchema; anyOf?: GeminiGenerateContentSchema[];
  required?: string[]; propertyOrdering?: string[]; minimum?: MaybeRaw<number>; maximum?: MaybeRaw<number>; pattern?: string;
  default?: unknown; example?: unknown;
  minItems?: string; maxItems?: string; minLength?: string; maxLength?: string; minProperties?: string; maxProperties?: string;
}
export interface GeminiGenerateContentVoiceConfig { voice?: string; prebuiltVoiceConfig?: { voiceName?: string } }
export interface GeminiGenerateContentImageOutputOptions { mimeType?: string; compressionQuality?: MaybeRaw<number> }
export interface GeminiGenerateContentImageConfig { aspectRatio?: string; imageSize?: string; background?: string; imageOutputOptions?: GeminiGenerateContentImageOutputOptions }
export interface GeminiGenerateContentGenerationConfig {
  temperature?: MaybeRaw<number>; topP?: MaybeRaw<number>; topK?: MaybeRaw<number>; maxOutputTokens?: MaybeRaw<number>; stopSequences?: string[]; candidateCount?: MaybeRaw<number>;
  presencePenalty?: MaybeRaw<number>; frequencyPenalty?: MaybeRaw<number>; seed?: MaybeRaw<number>;
  responseMimeType?: string; responseSchema?: GeminiGenerateContentSchema; responseJsonSchema?: unknown;
  responseModalities?: string[]; responseLogprobs?: boolean; logprobs?: MaybeRaw<number>; mediaResolution?: string;
  thinkingConfig?: GeminiGenerateContentThinkingConfig;
  imageConfig?: GeminiGenerateContentImageConfig;
  speechConfig?: { languageCode?: string; voiceConfig?: GeminiGenerateContentVoiceConfig; multiSpeakerVoiceConfig?: { speakerVoiceConfigs: { speaker: string; voiceConfig: GeminiGenerateContentVoiceConfig }[] } };
  enableAffectiveDialog?: boolean; enableEnhancedCivicAnswers?: boolean;
  translationConfig?: { targetLanguageCode: string; echoTargetLanguage?: boolean };
  audioTranscriptionConfig?: { languageCodes?: string[]; adaptationPhrases?: string[]; customVocabulary?: string[]; wordTimestamp?: boolean; diarization?: boolean; mode?: string; languageHints?: { languageCodes: string[] }; languageAuto?: Record<string, never> };
  responseFormat?: { text?: { mimeType?: string; schema?: unknown }; image?: { mimeType?: string; delivery?: string; aspectRatio?: string; imageSize?: string }; audio?: { mimeType?: string; sampleRate?: MaybeRaw<number>; bitRate?: MaybeRaw<number>; delivery?: string } };
}
export interface GeminiGenerateContentThinkingConfig { thinkingBudget?: MaybeRaw<number>; thinkingLevel?: 'THINKING_LEVEL_UNSPECIFIED' | 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH' | 'EXTRA_HIGH' | 'MAX' | (string & {}); includeThoughts?: boolean }
export interface GeminiGenerateContentFunctionCallingConfig { mode?: 'MODE_UNSPECIFIED' | 'AUTO' | 'NONE' | 'ANY' | 'VALIDATED' | (string & {}); allowedFunctionNames?: string[] }
export interface GeminiGenerateContentToolConfig { functionCallingConfig?: GeminiGenerateContentFunctionCallingConfig; retrievalConfig?: { latLng?: { latitude?: MaybeRaw<number>; longitude?: MaybeRaw<number> }; languageCode?: string }; includeServerSideToolInvocations?: boolean }
export interface GeminiGenerateContentToolGroup {
  functionDeclarations?: GeminiGenerateContentFunctionDeclaration[];
  googleSearch?: { timeRangeFilter?: { startTime?: string; endTime?: string }; searchTypes?: { imageSearch?: Record<string, never>; webSearch?: Record<string, never> }; excludeDomains?: string[] };
  googleSearchRetrieval?: { dynamicRetrievalConfig?: { mode?: string; dynamicThreshold?: MaybeRaw<number> } };
  codeExecution?: Record<string, never>;
  computerUse?: { environment: string; excludedPredefinedFunctions?: string[]; disabledSafetyPolicies?: string[]; enablePromptInjectionDetection?: boolean };
  urlContext?: Record<string, never>;
  fileSearch?: { fileSearchStoreNames: string[]; topK?: MaybeRaw<number>; metadataFilter?: string };
  mcpServers?: { name?: string; streamableHttpTransport?: { url?: string; headers?: Record<string, string>; timeout?: string; sseReadTimeout?: string; terminateOnClose?: boolean } }[];
  googleMaps?: { enableWidget?: boolean };
}
export interface GeminiGenerateContentFunctionDeclaration { name: string; description?: string; parameters?: GeminiGenerateContentSchema; parametersJsonSchema?: unknown; response?: GeminiGenerateContentSchema; responseJsonSchema?: unknown; behavior?: string }
export interface GeminiGenerateContentSafetySetting { category: string; threshold: string }
export interface GeminiGenerateContentSafetyRating { category: string; probability: string; blocked?: boolean }
export interface GeminiGenerateContentCitationMetadata { citationSources?: { startIndex?: MaybeRaw<number>; endIndex?: MaybeRaw<number>; uri?: string; license?: string }[] }
export interface GeminiGenerateContentLogprobCandidate { token?: string; tokenId?: MaybeRaw<number>; logProbability?: MaybeRaw<number> }
export interface GeminiGenerateContentGroundingChunk {
  web?: { uri?: string; title?: string; domain?: string };
  retrievedContext?: { uri?: string; title?: string; text?: string; fileSearchStore?: string; mediaId?: string; pageNumber?: MaybeRaw<number>; customMetadata?: { key?: string; stringValue?: string; numericValue?: MaybeRaw<number>; stringListValue?: { values?: string[] } }[] };
  maps?: { uri?: string; title?: string; text?: string; placeId?: string; placeAnswerSources?: { reviewSnippets?: { reviewId?: string; title?: string; googleMapsUri?: string }[] } };
  image?: { imageUri?: string; sourceUri?: string; domain?: string; title?: string };
}
export interface GeminiGenerateContentGroundingMetadata {
  webSearchQueries?: string[]; imageSearchQueries?: string[];
  searchEntryPoint?: { renderedContent?: string; sdkBlob?: string };
  groundingChunks?: GeminiGenerateContentGroundingChunk[];
  groundingSupports?: { groundingChunkIndices?: MaybeRaw<number>[]; confidenceScores?: MaybeRaw<number>[]; renderedParts?: MaybeRaw<number>[]; segment?: { partIndex?: MaybeRaw<number>; startIndex?: MaybeRaw<number>; endIndex?: MaybeRaw<number>; text?: string } }[];
  retrievalMetadata?: { googleSearchDynamicRetrievalScore?: MaybeRaw<number> };
  googleMapsWidgetContextToken?: string;
}
export interface GeminiGenerateContentCandidate {
  index?: MaybeRaw<number>; content?: GeminiGenerateContentContent;
  finishReason?: GeminiGenerateContentFinishReason; finishMessage?: string;
  safetyRatings?: GeminiGenerateContentSafetyRating[];
  tokenCount?: MaybeRaw<number>; avgLogprobs?: MaybeRaw<number>;
  citationMetadata?: GeminiGenerateContentCitationMetadata;
  logprobsResult?: { chosenCandidates?: GeminiGenerateContentLogprobCandidate[]; topCandidates?: { candidates?: GeminiGenerateContentLogprobCandidate[] }[]; logProbabilitySum?: MaybeRaw<number> };
  groundingMetadata?: GeminiGenerateContentGroundingMetadata;
  groundingAttributions?: { sourceId?: { groundingPassage?: { passageId?: string; partIndex?: MaybeRaw<number> }; semanticRetrieverChunk?: { source?: string; chunk?: string } }; content?: GeminiGenerateContentContent }[];
  urlContextMetadata?: { urlMetadata?: { retrievedUrl?: string; urlRetrievalStatus?: string }[] };
}
export type GeminiGenerateContentFinishReason = 'FINISH_REASON_UNSPECIFIED' | 'STOP' | 'MAX_TOKENS' | 'SAFETY' | 'RECITATION' | 'LANGUAGE' | 'OTHER' | 'BLOCKLIST' | 'PROHIBITED_CONTENT' | 'SPII' | 'MALFORMED_FUNCTION_CALL' | 'IMAGE_SAFETY' | 'IMAGE_PROHIBITED_CONTENT' | 'IMAGE_OTHER' | 'NO_IMAGE' | 'IMAGE_RECITATION' | 'UNEXPECTED_TOOL_CALL' | 'TOO_MANY_TOOL_CALLS' | 'MISSING_THOUGHT_SIGNATURE' | 'MALFORMED_RESPONSE' | 'ESCALATION' | 'PUP_LIMITED_DISABLED' | (string & {});
export interface GeminiGenerateContentModalityTokenCount { modality?: string; tokenCount?: MaybeRaw<number> }
export interface GeminiGenerateContentUsageMetadata {
  promptTokenCount?: MaybeRaw<number>; candidatesTokenCount?: MaybeRaw<number>; totalTokenCount?: MaybeRaw<number>; cachedContentTokenCount?: MaybeRaw<number>; thoughtsTokenCount?: MaybeRaw<number>; toolUsePromptTokenCount?: MaybeRaw<number>;
  promptTokensDetails?: GeminiGenerateContentModalityTokenCount[]; cacheTokensDetails?: GeminiGenerateContentModalityTokenCount[]; candidatesTokensDetails?: GeminiGenerateContentModalityTokenCount[]; toolUsePromptTokensDetails?: GeminiGenerateContentModalityTokenCount[];
  serviceTier?: string;
}
export interface GeminiGenerateContentResult {
  candidates?: GeminiGenerateContentCandidate[]; usageMetadata?: GeminiGenerateContentUsageMetadata; modelVersion?: string; responseId?: string; turnToken?: string;
  promptFeedback?: { blockReason?: string; blockReasonMessage?: string; safetyRatings?: GeminiGenerateContentSafetyRating[] };
  modelStatus?: { retirementTime?: string; message?: string; modelStage?: string };
}
// Developer REST CountTokensResponse.
// https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta
export interface GeminiGenerateContentCountTokensResult {
  totalTokens: MaybeRaw<number>;
  cachedContentTokenCount?: MaybeRaw<number>;
  promptTokensDetails?: GeminiGenerateContentModalityTokenCount[];
  cacheTokensDetails?: GeminiGenerateContentModalityTokenCount[];
  [key: string]: unknown;
}
export type GeminiGenerateContentStreamEvent = GeminiGenerateContentResult | GoogleRpcErrorResponse;

export {
  decodeGeminiGenerateContentError,
  isGeminiGenerateContentErrorEvent,
} from './error.ts';
export { GEMINI_GENERATE_CONTENT_CANDIDATE_KEYS, GEMINI_GENERATE_CONTENT_RESULT_KEYS } from './field-keys.ts';
export { GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE, createGeminiGenerateContentCandidateCompletion, isGeminiGenerateContentPromptBlockReason, isGeminiGenerateContentTerminalEvent, collectGeminiGenerateContentProtocolEventsToResult } from './to-result.ts';
export { appendGeminiGenerateContentPart, createGeminiGenerateContentEventAccumulator, isGeminiGenerateContentTerminalFinishReason, mergeGeminiGenerateContentLogprobsResult, reassembleGeminiGenerateContentEvents, type GeminiGenerateContentEventAccumulator } from './reassemble.ts';
export { geminiGenerateContentProtocolFrameToSSEFrame } from './to-sse.ts';
export {
  decodeGeminiGenerateContentStream,
  type DecodeGeminiGenerateContentStreamOptions,
} from './stream.ts';

export { geminiGenerateContentPartKind, hasGeminiGenerateContentPartData, type GeminiGenerateContentPartKind } from './part.ts';
export {
  GEMINI_COUNT_TOKENS_PAYLOAD_SPILL_SCHEMA,
  GEMINI_GENERATE_CONTENT_PAYLOAD_SPILL_SCHEMA,
} from './spill-schema.ts';
export {
  geminiGenerateContentWantsImageOutput,
  hasGeminiGenerateContentInlineInputImages,
} from './modality.ts';
