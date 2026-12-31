import type { chatgptWebEn } from './locales/en';
import { createUpstreamTranslation } from '@floway-dev/upstream-web/vendor';

export const { useTranslation } = createUpstreamTranslation<'chatgpt', typeof chatgptWebEn>();
