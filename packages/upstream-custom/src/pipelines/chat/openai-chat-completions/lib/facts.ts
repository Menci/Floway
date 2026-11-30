import type { JsonObject } from '@floway-dev/protocols/common';
import { upstreamFactsFor } from '@floway-dev/upstream';

export const openaiChatCompletionsSpace = upstreamFactsFor<'openaiChatCompletions'>()
  .extend<{ wirePayload: JsonObject }>();
