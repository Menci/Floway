/**
 * Degenerate Copilot tool-call streams have been observed to emit nothing but
 * line breaks / tabs in function `arguments` until `max_tokens`, which keeps
 * the client hanging while never producing valid JSON.
 *
 * Two stages (OpenAI Chat Completions and OpenAI Responses) share this counter
 * and threshold so the defense fires the same way on both upstream shapes.
 *
 * Implemented with native linear-time RegExp scans rather than a JS character
 * loop so the hot SSE guard stays fast even when executed inside an ES6+
 * interpreter (such as `sval` on Cloudflare Workers).
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/commit/4c0d775e1dc6b8648c7ad5f21fb783fc3246facf
 * - https://github.com/caozhiyuan/copilot-api/commit/3cdc32c0811469da9eebec5ca3892caf068df542
 */
export const MAX_CONSECUTIVE_WHITESPACE = 20;

export interface WhitespaceOverflowResult {
  count: number;
  exceeded: boolean;
}

const COUNTED_WHITESPACE_TEST = /[\r\n\t]/;
const NON_WHITESPACE_TEST = /[^ \r\n\t]/;
const SPACE_GLOBAL = / /g;
// Anchored to start-of-string or immediately after a non-whitespace character
// so long runs of plain spaces never cause quadratic backtracking.
const COUNTED_WHITESPACE_SPAN_SOURCE = '(?:^|(?<=[^ \\r\\n\\t]))[ \\r\\n\\t]*[\\r\\n\\t][ \\r\\n\\t]*';

export const checkWhitespaceOverflow = (text: string, currentCount: number): WhitespaceOverflowResult => {
  if (!COUNTED_WHITESPACE_TEST.test(text)) {
    return {
      count: NON_WHITESPACE_TEST.test(text) ? 0 : currentCount,
      exceeded: false,
    };
  }

  const spanPattern = new RegExp(COUNTED_WHITESPACE_SPAN_SOURCE, 'g');
  let match: RegExpExecArray | null;
  while ((match = spanPattern.exec(text)) !== null) {
    const base = match.index === 0 ? currentCount : 0;
    const counted = match[0].replace(SPACE_GLOBAL, '').length;
    if (base + counted > MAX_CONSECUTIVE_WHITESPACE) {
      return {
        count: Math.max(base + 1, MAX_CONSECUTIVE_WHITESPACE + 1),
        exceeded: true,
      };
    }
    if (match.index + match[0].length === text.length) {
      return { count: base + counted, exceeded: false };
    }
  }

  return { count: 0, exceeded: false };
};
