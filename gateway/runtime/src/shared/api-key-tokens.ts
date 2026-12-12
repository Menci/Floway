import { customAlphabet } from 'nanoid';

export { CUSTOM_API_KEY_MAX_LENGTH, KEY_SOURCES, type KeySource } from '@floway-dev/gateway-contracts';

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

const randomBase62 = customAlphabet(BASE62, 20);

export const generateApiKeyToken = (): string =>
  `sk-${randomBase62()}T3BlbkFJ${randomBase62()}`;
