import type { UpstreamModel } from '@floway-dev/upstream';
import {
  IMAGE_ENDPOINT_KEYS,
  modelSupportsImageOutput,
} from '@floway-dev/upstream-shared';

export type ImageGenerationTargetApi =
  | 'openaiImagesGenerations'
  | 'geminiGenerateContent';

export type ImageEditTargetApi =
  | 'openaiImagesEdits'
  | 'geminiGenerateContent';

export type ImageTargetApi = ImageGenerationTargetApi | ImageEditTargetApi;

export const IMAGE_GENERATION_TARGET_PREFERENCE: readonly ImageGenerationTargetApi[] = [
  'openaiImagesGenerations',
  'geminiGenerateContent',
];

export const IMAGE_EDIT_TARGET_PREFERENCE: readonly ImageEditTargetApi[] = [
  'openaiImagesEdits',
  'geminiGenerateContent',
];

const PURE_IMAGE_ENDPOINTS: ReadonlySet<string> = new Set(IMAGE_ENDPOINT_KEYS);

export const preferNativeImageTarget = <const T extends ImageTargetApi>(
  nativeTarget: T,
  targets: readonly T[],
): readonly T[] => [
  nativeTarget,
  ...targets.filter(target => target !== nativeTarget),
];

export interface ImageTargetPicker<T extends ImageTargetApi = ImageTargetApi> {
  readonly canServe: (model: UpstreamModel) => boolean;
  readonly pick: (model: UpstreamModel) => T;
}

const modelSupportsImageTarget = (
  model: UpstreamModel,
  target: ImageTargetApi,
  nativeTarget?: ImageTargetApi,
): boolean => {
  if (model.endpoints[target] === undefined) return false;
  if (PURE_IMAGE_ENDPOINTS.has(target)) return true;
  // Native protocol stays permissive so operator-configured models without
  // explicit output modality metadata still reach their upstream for validation;
  // cross-protocol translation requires explicit `image` output capability.
  return target === nativeTarget || modelSupportsImageOutput(model);
};

// Ordered capability picker for image generation and editing targets, mirroring
// `chatTargetPicker`. Adding a new image-capable protocol extends the shared
// target preference lists above without modifying existing candidate filters.
export const imageTargetPicker = <const T extends ImageTargetApi>(
  preference: readonly T[],
  options: { readonly nativeTarget?: T } = {},
): ImageTargetPicker<T> => {
  const { nativeTarget } = options;
  const find = (model: UpstreamModel): T | null => {
    for (const key of preference) {
      if (modelSupportsImageTarget(model, key, nativeTarget)) return key;
    }
    return null;
  };
  return {
    canServe: model => find(model) !== null,
    pick: model => {
      const out = find(model);
      if (out === null) {
        throw new Error('imageTargetPicker.pick called on a model the picker rejects — filter via canServe first');
      }
      return out;
    },
  };
};
