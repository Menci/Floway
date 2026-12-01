import parseHttpDate from 'http-dates';

import type { CandidateEntry, SelectedCandidate } from '../facts.ts';
import { getHeader, type HttpResponseFact } from '@floway-dev/http';

// https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3
export const retryAtFromHttp = (http: HttpResponseFact | null): number | null => {
  if (http === null) return null;
  const header = getHeader(http.headers, 'retry-after');
  if (typeof header !== 'string' || header.trim() === '') return null;
  const value = header.trim();
  const now = Date.now();
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const time = now + Number(value) * 1000;
    return Number.isFinite(time) ? time : null;
  }
  try {
    return Math.max(now, parseHttpDate(value).getTime());
  } catch {
    // http-dates signals a malformed upstream header by throwing.
    return null;
  }
};

export const identifySelectedCandidate = (
  candidate: CandidateEntry,
  downstreamCandidate: SelectedCandidate | undefined,
): SelectedCandidate => ({
  upstream: candidate.upstream,
  model: candidate.model,
  ...(candidate.rules !== undefined ? { aliasRules: candidate.rules } : {}),
  ...(downstreamCandidate?.targetApi !== undefined ? { targetApi: downstreamCandidate.targetApi } : {}),
});
