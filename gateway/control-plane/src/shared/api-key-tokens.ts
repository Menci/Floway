import { customAlphabet } from 'nanoid';

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

const randomBase62 = customAlphabet(BASE62, 20);

export const generateApiKeyToken = (): string =>
  `sk-${randomBase62()}T3BlbkFJ${randomBase62()}`;
