import type { kimiCodeWebEn } from './locales/en';
import { createUpstreamTranslation } from '@floway-dev/upstream-web/vendor';

export const { useTranslation } = createUpstreamTranslation<'kimi-code', typeof kimiCodeWebEn>();
