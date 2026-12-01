import { encodeHex } from '@floway-dev/protocols/common';

export const createOpenAIResponsesResponseId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `resp_${encodeHex(bytes)}`;
};
