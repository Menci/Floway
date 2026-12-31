import type { copilotWebEn } from './locales/en';
import { createUpstreamTranslation } from '@floway-dev/upstream-web/vendor';

export const { useTranslation } = createUpstreamTranslation<'copilot', typeof copilotWebEn>();
