import {
  CHATGPT_CLI_VERSION,
  CHATGPT_ORIGINATOR,
  CHATGPT_USER_AGENT,
} from '../../../../constants.ts';
import { trimHeader } from '../../../common/lib/codex-request.ts';
import type { HttpHeaders } from '@floway-dev/pipeline';

// Image endpoints honor caller `originator` and `x-codex-image-turn-id`.
// https://github.com/openai/codex/blob/646f7c0a91b8e327d263335da68ae8ef212895ce/codex-rs/ext/image-generation/src/backend.rs#L81-L89
export const CHATGPT_IMAGES_ALLOWED_INBOUND_HEADERS = [
  'x-codex-image-turn-id',
  'originator',
] as const;

export const buildImageWireHeaders = (headers: HttpHeaders, turnId: string): HttpHeaders => [
  ['originator', trimHeader(headers, 'originator') ?? CHATGPT_ORIGINATOR],
  ['user-agent', CHATGPT_USER_AGENT],
  ['version', CHATGPT_CLI_VERSION],
  ['accept', 'application/json'],
  ['content-type', 'application/json'],
  ['x-codex-image-turn-id', turnId],
];
