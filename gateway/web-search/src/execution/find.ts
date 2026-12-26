import type { SearchFindResult, SearchMatch, SearchPage } from '../ir/result.ts';

const findMatches = (
  text: string,
  pattern: string,
  opts: { maxMatches: number; contextChars: number },
): SearchMatch[] => {
  if (pattern.length === 0) return [];
  const lowerText = text.toLowerCase();
  const lowerPat = pattern.toLowerCase();
  const matches: SearchMatch[] = [];
  let from = 0;
  while (matches.length < opts.maxMatches) {
    const idx = lowerText.indexOf(lowerPat, from);
    if (idx < 0) break;
    const beforeStart = Math.max(0, idx - opts.contextChars);
    const afterEnd = Math.min(text.length, idx + lowerPat.length + opts.contextChars);
    matches.push({
      before: text.slice(beforeStart, idx),
      matched: text.slice(idx, idx + lowerPat.length),
      after: text.slice(idx + lowerPat.length, afterEnd),
    });
    from = idx + lowerPat.length;
  }
  return matches;
};

// https://github.com/openai/gpt-oss/blob/285b05d96dea9ce7da52ecbbe86791f18239c510/gpt_oss/tools/simple_browser/simple_browser_tool.py
export const findInPage = (page: SearchPage, pattern: string): SearchFindResult => ({
  requestedUrl: page.requestedUrl,
  returnedUrl: page.returnedUrl,
  matches: findMatches(page.content, pattern, { maxMatches: 10, contextChars: 200 }),
  truncated: page.truncated,
  searchedBytes: page.truncated ? new TextEncoder().encode(page.content).length : page.fullContentBytes,
  fullContentBytes: page.fullContentBytes,
});
