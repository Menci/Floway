import type { IRInputCacheControl, IRInputDocument, IRInputDocumentContentPart, IRInputMedia } from '../ir/input/types.ts';
import { TranslateInputException } from './input-error.ts';
import type { TextValue } from '@floway-dev/json-shared';

export const DOCUMENT_CLOSE_TAG = '</document>';

export const documentOpening = (document: IRInputDocument): string => {
  const escape = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return [
    '<document>',
    ...(document.title == null ? [] : [`<title>${escape(document.title)}</title>`]),
    ...(document.context == null ? [] : [`<context>${escape(document.context)}</context>`]),
  ].join('\n');
};

export const documentImage = (part: Extract<IRInputDocumentContentPart, { type: 'image' }>): IRInputMedia => {
  if (part.transformations?.oversized_image !== undefined) {
    throw new TranslateInputException('Cannot translate document image transformations to this protocol.');
  }
  return part.image;
};

export const frameDocument = <T>(
  document: IRInputDocument,
  handlers: {
    readonly text: (text: TextValue, cache?: IRInputCacheControl | null) => T;
    readonly media: (media: IRInputMedia) => T;
    readonly image: (media: IRInputMedia, detail?: string | null, cache?: IRInputCacheControl | null) => T;
  },
): T[] => {
  const { source } = document;
  const body = source.source_kind === 'media'
    ? [handlers.media(source.media)]
    : source.source_kind === 'text'
      ? [handlers.text(source.text)]
      : source.content.map(part => part.type === 'text'
          ? handlers.text(part.text, part.cache_control)
          : handlers.image(documentImage(part), part.detail, part.cache_control));
  return [
    handlers.text(documentOpening(document)),
    ...body,
    handlers.text(DOCUMENT_CLOSE_TAG, document.cache_control),
  ];
};

export const liftedAttachmentNoun = (
  kinds: ReadonlySet<'image' | 'file' | 'audio' | 'document'>,
): string =>
  kinds.size > 1
    ? 'Attachments'
    : kinds.has('image')
      ? 'Image output'
      : kinds.has('file')
        ? 'File output'
        : kinds.has('audio')
          ? 'Audio output'
          : 'Document output';
