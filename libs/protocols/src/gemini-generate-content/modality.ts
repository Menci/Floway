import { isImageMediaType, mediaTypeEssence } from '../common/index.ts';
import type { GeminiGenerateContentPayload } from './index.ts';
import type { TextValue } from '@floway-dev/json-shared';

export const geminiGenerateContentWantsImageOutput = (
  payload: GeminiGenerateContentPayload<TextValue>,
): boolean =>
  (payload.generationConfig?.responseModalities ?? []).some(
    modality => typeof modality === 'string' && modality.toUpperCase() === 'IMAGE',
  );

export const hasGeminiGenerateContentInlineInputImages = (
  payload: GeminiGenerateContentPayload<TextValue>,
): boolean =>
  (payload.contents ?? []).some(content =>
    (content.parts ?? []).some(part => {
      if (part.thought === true || part.inlineData === undefined) return false;
      const essence = mediaTypeEssence(part.inlineData.mimeType);
      return essence !== null && isImageMediaType(essence);
    }));
