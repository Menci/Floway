import { getHeader, setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import { shapeClaudeCodeRequest as shapeSharedClaudeCodeRequest } from '@floway-dev/upstream/client-profiles';

const addOAuthBeta = (headers: HttpHeaders): HttpHeaders => {
  const beta = getHeader(headers, 'anthropic-beta');
  const tokens = typeof beta === 'string' ? beta.split(',') : [];
  if (tokens.includes('oauth-2025-04-20')) return headers;
  return setHeader(headers, 'anthropic-beta', ['oauth-2025-04-20', ...tokens].join(','));
};

export const shapeClaudeCodeRequest = async (...args: Parameters<typeof shapeSharedClaudeCodeRequest>) => {
  const shaped = await shapeSharedClaudeCodeRequest(...args);
  return shaped.shaped ? shaped : { ...shaped, headers: addOAuthBeta(shaped.headers) };
};
