import type { GeminiGenerateContentInterceptor } from './types.ts';
import { meteringBillableUsage } from '../../shared/billable-usage-meter.ts';
import { billableUsageFromGeminiGenerateContentEvent } from '@floway-dev/protocols/gemini-generate-content';

export const withBillableUsageMetered: GeminiGenerateContentInterceptor = meteringBillableUsage(
  'geminiGenerateContent',
  () => billableUsageFromGeminiGenerateContentEvent,
);
