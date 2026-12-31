import type { ollamaWebEn } from './locales/en';
import { createUpstreamTranslation } from '@floway-dev/upstream-web/vendor';

export const { useTranslation } = createUpstreamTranslation<'ollama', typeof ollamaWebEn>();
