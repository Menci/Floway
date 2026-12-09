import { chatTargetPicker } from '../../common/index.ts';

export const geminiGenerateContentCountTokensTarget = chatTargetPicker([
  'geminiGenerateContent',
  'anthropicMessages',
]);
