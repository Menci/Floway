import type { LazyText } from '@floway-dev/json-shared';

interface EagerUploadedFile {
  readonly name: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
}

export interface LazyUploadedFile {
  readonly name: string;
  readonly mediaType: string;
  readonly lazyBase64: LazyText;
  readonly byteLength: number;
}

export type UploadedFile = EagerUploadedFile | LazyUploadedFile;

export const isLazyUploadedFile = (file: UploadedFile): file is LazyUploadedFile =>
  'lazyBase64' in file;

export interface HttpMultipartPart {
  readonly name: string;
  readonly value: string | UploadedFile;
}

export type HttpRequestBody =
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'multipart'; readonly parts: readonly HttpMultipartPart[] }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'none' };

export type BufferedHttpBody =
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
  | { readonly kind: 'none' };
