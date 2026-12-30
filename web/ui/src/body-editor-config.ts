// Above 512 KiB or any line above 20,000 chars (such as inline base64 images
// or large tool payloads), word wrapping and full JSON language-worker
// validation dominate main-thread time. Keep the complete opaque body verbatim
// while defaulting to unwrapped rendering and viewport-only syntax highlighting.
export const LARGE_BODY_CHARS = 512 * 1024;
export const LARGE_BODY_LINE_CHARS = 20_000;
export const READONLY_JSON_LANGUAGE = 'floway-json-readonly';

export const isLargeBody = (text: string): boolean => {
  if (text.length >= LARGE_BODY_CHARS) return true;
  let lineStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      if (i - lineStart >= LARGE_BODY_LINE_CHARS) return true;
      lineStart = i + 1;
    }
  }
  return text.length - lineStart >= LARGE_BODY_LINE_CHARS;
};

export const bodyEditorLanguageFor = (json: boolean, large: boolean): string =>
  !json ? 'plaintext' : large ? READONLY_JSON_LANGUAGE : 'json';

export const bodyEditorOptionsFor = ({
  label,
  large,
  wrap,
}: {
  label: string;
  large: boolean;
  wrap: boolean;
}) => ({
  ariaLabel: label,
  bracketPairColorization: { enabled: !large },
  folding: !large,
  guides: {
    bracketPairs: false as const,
    highlightActiveIndentation: !large,
    indentation: !large,
  },
  links: !large,
  matchBrackets: large ? ('never' as const) : ('always' as const),
  maxTokenizationLineLength: LARGE_BODY_LINE_CHARS,
  occurrencesHighlight: large ? ('off' as const) : ('singleFile' as const),
  renderValidationDecorations: 'off' as const,
  selectionHighlight: !large,
  stickyScroll: { enabled: false },
  unicodeHighlight: {
    ambiguousCharacters: !large,
    invisibleCharacters: !large,
    nonBasicASCII: false,
  },
  wordWrap: wrap ? ('on' as const) : ('off' as const),
});
