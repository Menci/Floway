import { describe, expect, it } from 'vitest';

import {
  bodyEditorLanguageFor,
  bodyEditorOptionsFor,
  isLargeBody,
  LARGE_BODY_CHARS,
  LARGE_BODY_LINE_CHARS,
  READONLY_JSON_LANGUAGE,
} from '../src/body-editor-config';

describe('BodyEditor large opaque body configuration', () => {
  it('treats normal bodies as regular and triggers large-body mode on total size or single-line length', () => {
    expect(isLargeBody('{"ok":true}')).toBe(false);
    expect(isLargeBody(`${'a'.repeat(999)}\n`.repeat(Math.floor((LARGE_BODY_CHARS - 1) / 1000)))).toBe(false);
    expect(isLargeBody('a'.repeat(LARGE_BODY_CHARS))).toBe(true);
    expect(isLargeBody(`{\n  "image": "${'A'.repeat(LARGE_BODY_LINE_CHARS)}"\n}`)).toBe(true);
  });

  it('switches large JSON bodies to the lightweight read-only Monarch language while keeping normal JSON and plaintext intact', () => {
    expect(bodyEditorLanguageFor(true, false)).toBe('json');
    expect(bodyEditorLanguageFor(true, true)).toBe(READONLY_JSON_LANGUAGE);
    expect(bodyEditorLanguageFor(false, false)).toBe('plaintext');
    expect(bodyEditorLanguageFor(false, true)).toBe('plaintext');
  });

  it('disables expensive Monaco analyses and respects wrap toggling without truncating content', () => {
    expect(bodyEditorOptionsFor({ label: 'Client response', large: false, wrap: true })).toMatchObject({
      ariaLabel: 'Client response',
      bracketPairColorization: { enabled: true },
      folding: true,
      guides: { indentation: true, bracketPairs: false, highlightActiveIndentation: true },
      links: true,
      matchBrackets: 'always',
      occurrencesHighlight: 'singleFile',
      renderValidationDecorations: 'off',
      selectionHighlight: true,
      stickyScroll: { enabled: false },
      unicodeHighlight: { ambiguousCharacters: true, invisibleCharacters: true, nonBasicASCII: false },
      wordWrap: 'on',
    });

    expect(bodyEditorOptionsFor({ label: 'Client request', large: true, wrap: false })).toMatchObject({
      ariaLabel: 'Client request',
      bracketPairColorization: { enabled: false },
      folding: false,
      guides: { indentation: false, bracketPairs: false, highlightActiveIndentation: false },
      links: false,
      matchBrackets: 'never',
      maxTokenizationLineLength: LARGE_BODY_LINE_CHARS,
      occurrencesHighlight: 'off',
      renderValidationDecorations: 'off',
      selectionHighlight: false,
      stickyScroll: { enabled: false },
      unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false, nonBasicASCII: false },
      wordWrap: 'off',
    });

    expect(bodyEditorOptionsFor({ label: 'Client request', large: true, wrap: true }).wordWrap).toBe('on');
  });
});
