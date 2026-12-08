import { chatTargetPicker } from '../../common/index.ts';
import { required } from '@floway-dev/pipeline';

export const anthropicMessagesCountTokensTarget = chatTargetPicker([
  'anthropicMessages',
  'geminiGenerateContent',
]);

export const COUNT_TOKENS_TARGET_REQUEST = {
  'inbound.headers': required,
  candidate: required,
  upstream: required,
  model: required,
  payload: required,
} as const;

export const COUNT_TOKENS_TARGET_RESPONSE = {
  'http.head': required,
  response: required,
} as const;
