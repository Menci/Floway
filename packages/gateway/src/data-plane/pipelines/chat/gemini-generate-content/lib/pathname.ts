const GEMINI_MODEL_ACTION_PREFIX_RE = /^\/(?:v1|v1beta)\/models\/(.+)$/;

export type ParsedGeminiModelAction =
  | { readonly kind: 'ok'; readonly model: string; readonly action: string }
  | { readonly kind: 'invalid'; readonly raw: string };

const decodePathnameSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

// The Gemini generateContent wire API encodes both model id and action in one
// path segment (e.g. `/v1beta/models/gemini-2.5-pro:streamGenerateContent`).
export const parseGeminiModelActionPathname = (pathname: string): ParsedGeminiModelAction | null => {
  const match = GEMINI_MODEL_ACTION_PREFIX_RE.exec(pathname);
  if (match === null) return null;
  const raw = decodePathnameSegment(match[1]!);
  const separator = raw.lastIndexOf(':');
  if (separator <= 0 || separator === raw.length - 1) {
    return { kind: 'invalid', raw };
  }
  return {
    kind: 'ok',
    model: raw.slice(0, separator).replace(/^models\//, ''),
    action: raw.slice(separator + 1),
  };
};
