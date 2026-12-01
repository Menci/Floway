import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type {
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiChatCompletions'>();

export const rewriteOpenAIChatCompletionsRoles = defineStage({
  name: 'openaiChatCompletions.rewrite-roles',
  through: {
    request: {
      needs: {
        payload: required<OpenAIChatCompletionsPayloadEx>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { payload: required<OpenAIChatCompletionsPayloadEx>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: (facts, scope) => {
    const flags = facts.model.enabledFlags;
    const rewriteSystemToDeveloper = flags.includes('rewrite-system-to-developer');
    const rewriteDeveloperToSystem = flags.includes('rewrite-developer-to-system');
    const rewriteMidConvSystemToUser = flags.includes('rewrite-mid-conv-system-to-user');
    if (!rewriteSystemToDeveloper && !rewriteDeveloperToSystem && !rewriteMidConvSystemToUser) {
      return scope.next(facts);
    }

    let crossedLeadingSystemRun = false;
    const messages = facts.payload.messages.map(message => {
      let mapped: OpenAIChatCompletionsMessage = message;
      if (rewriteSystemToDeveloper && mapped.role === 'system') mapped = { ...mapped, role: 'developer' };
      if (rewriteDeveloperToSystem && mapped.role === 'developer') mapped = { ...mapped, role: 'system' };
      if (!crossedLeadingSystemRun && mapped.role !== 'system') crossedLeadingSystemRun = true;
      if (rewriteMidConvSystemToUser && crossedLeadingSystemRun && mapped.role === 'system') {
        mapped = { ...mapped, role: 'user' };
      }
      return mapped;
    });
    return scope.next({ ...facts, payload: { ...facts.payload, messages } });
  },
});
