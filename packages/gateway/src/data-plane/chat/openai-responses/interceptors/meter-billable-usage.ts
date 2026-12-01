import type { OpenAIResponsesInterceptor } from './types.ts';
import { meteringBillableUsage } from '../../shared/billable-usage-meter.ts';
import { billableUsageFromOpenAIResponsesEvent } from '../usage.ts';

export const withBillableUsageMetered: OpenAIResponsesInterceptor = meteringBillableUsage(
  'openaiResponses',
  () => billableUsageFromOpenAIResponsesEvent,
);
