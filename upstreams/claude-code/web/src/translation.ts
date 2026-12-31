import type { claudeCodeWebEn } from './locales/en';
import { createUpstreamTranslation } from '@floway-dev/upstream-web/vendor';

export const { useTranslation } = createUpstreamTranslation<'claude-code', typeof claudeCodeWebEn>();
export type TFunction = ReturnType<typeof useTranslation>['t'];
