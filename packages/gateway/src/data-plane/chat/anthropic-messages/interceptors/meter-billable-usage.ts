import type { AnthropicMessagesInterceptor } from './types.ts';
import { meteringBillableUsage } from '../../shared/billable-usage-meter.ts';
import { createAnthropicMessagesBillableUsageReader } from '../usage.ts';

export const withBillableUsageMetered: AnthropicMessagesInterceptor = meteringBillableUsage(
  'anthropicMessages',
  createAnthropicMessagesBillableUsageReader,
);
