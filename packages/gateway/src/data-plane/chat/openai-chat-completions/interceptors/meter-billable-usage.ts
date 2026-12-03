import type { OpenAIChatCompletionsInterceptor } from './types.ts';
import { meteringBillableUsage } from '../../shared/billable-usage-meter.ts';
import { billableUsageFromOpenAIChatCompletionsEvent } from '../usage.ts';

export const withBillableUsageMetered: OpenAIChatCompletionsInterceptor = meteringBillableUsage(
  'openaiChatCompletions',
  () => billableUsageFromOpenAIChatCompletionsEvent,
);
