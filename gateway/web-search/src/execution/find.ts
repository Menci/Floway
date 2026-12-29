import type { SearchMatch } from '../ir/result.ts';

const MAX_FIND_MATCHES = 10;
const FIND_CONTEXT_CHARS = 200;

export const findInPage = (text: string, pattern: string): SearchMatch[] => {
  if (pattern.length === 0) return [];
  const lowerText = text.toLowerCase();
  const lowerPat = pattern.toLowerCase();
  const matches: SearchMatch[] = [];
  let from = 0;
  while (matches.length < MAX_FIND_MATCHES) {
    const idx = lowerText.indexOf(lowerPat, from);
    if (idx < 0) break;
    const beforeStart = Math.max(0, idx - FIND_CONTEXT_CHARS);
    const afterEnd = Math.min(text.length, idx + lowerPat.length + FIND_CONTEXT_CHARS);
    matches.push({
      before: text.slice(beforeStart, idx),
      matched: text.slice(idx, idx + lowerPat.length),
      after: text.slice(idx + lowerPat.length, afterEnd),
    });
    from = idx + lowerPat.length;
  }
  return matches;
};
