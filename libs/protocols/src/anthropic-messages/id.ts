import { encodeHex } from '../common/base-encoding.ts';

// Anthropic identifies a message with `msg_` and a request with `req_`,
// followed by an opaque token. 12 random bytes render as the 24-character
// token length Anthropic emits.
// https://platform.claude.com/docs/en/api/messages
export const generateAnthropicId = (prefix: 'msg' | 'req'): string => {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `${prefix}_${encodeHex(bytes)}`;
};
