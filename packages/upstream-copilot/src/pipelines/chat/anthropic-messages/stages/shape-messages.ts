import { CONTEXT_1M_BETA, copilotModelSupportsFastVariant } from '../../../../model-selection.ts';
import { copilotRawModelsOf, rawModelFor } from '../../../../models.ts';
import { copilotOperationFacts } from '../../../common/facts.ts';
import {
  applyTopLevelCacheControl,
  stripCacheControlExtensions,
  stripEagerInputStreaming,
} from '../lib/cache-control.ts';
import { parseUserIdMetadata, sessionUuid } from '../lib/claude-metadata.ts';
import {
  applyClaudeAgentHeaders,
  applyCompactHeaders,
  classifyCompact,
  deriveAnthropicInitiator,
  hasAnthropicImage,
  normalizeAnthropicBeta,
} from '../lib/headers.ts';
import { stampFastSpeedOnEvent, stripAnthropicSpeed } from '../lib/speed-fast.ts';
import { omitThinkingTextFromEvent, promoteThinkingDisplay } from '../lib/thinking-display.ts';
import { setHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamModel,
  UpstreamOutcome,
} from '@floway-dev/upstream';

export const shapeAnthropicMessagesStage = copilotOperationFacts<'anthropicMessages'>().defineStage({
  name: 'copilot:anthropic-messages:shape',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        model: required<UpstreamModel>(),
        payload: required<AnthropicMessagesRequestPayload>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
        payload: required<AnthropicMessagesRequestPayload>(),
        'copilot.rawModelId': required<string>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    },
  },
  execute: async (facts, scope) => {
    const incomingBody = facts.payload.body;

    // Fast Mode is a hard contract on Anthropic Messages: reject unsupported
    // models with Anthropic's canonical 400 invalid_request_error before any
    // image compression or token exchange runs.
    // https://docs.claude.com/en/build-with-claude/fast-mode
    // https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/ai/test/anthropic-fast-mode.test.ts
    if (incomingBody.speed === 'fast' && !copilotModelSupportsFastVariant(copilotRawModelsOf(facts.model))) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: {
            body: {
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: `'${facts.model.id}' does not support the \`speed\` parameter.`,
              },
            },
            source: 'local',
            status: 400,
          },
        },
      };
    }

    // Resolve raw variant before stripping `speed` and normalizing `anthropicBeta`
    // so `context-1m-2025-08-07` and `speed: 'fast'` guide variant selection.
    const rawModel = rawModelFor(facts.model, 'anthropicMessages', {
      context1m: facts.payload.anthropicBeta.includes(CONTEXT_1M_BETA),
      reasoningEffort: incomingBody.output_config?.effort ?? undefined,
      fast: incomingBody.speed === 'fast',
    });

    const compactClass = classifyCompact(incomingBody);
    const metadata = parseUserIdMetadata(incomingBody.metadata?.user_id ?? undefined);

    const { body: speedStrippedBody, stampFast } = stripAnthropicSpeed(incomingBody);
    const { body: thinkingBody, shouldExposeOmitted } = promoteThinkingDisplay(speedStrippedBody, facts.model.id);
    const body = stripEagerInputStreaming(
      stripCacheControlExtensions(
        applyTopLevelCacheControl(thinkingBody),
      ),
    );

    // Derive x-initiator first, then apply compact overrides so compact and
    // auto-continue prompts reliably keep `x-initiator: agent` without being
    // overwritten. Claude agent headers run after compact so Claude Code SDK
    // compact calls keep `x-initiator: agent` while adopting `messages-proxy`.
    let headers = setHeader(facts['http.headers'], 'x-initiator', deriveAnthropicInitiator(body.messages));
    headers = applyCompactHeaders(headers, compactClass);
    headers = applyClaudeAgentHeaders(headers, facts.model.id, metadata);
    if (metadata.sessionId) {
      headers = setHeader(headers, 'x-interaction-id', await sessionUuid(metadata.sessionId));
    }
    if (hasAnthropicImage(body.messages)) {
      headers = setHeader(headers, 'copilot-vision-request', 'true');
    }

    const anthropicBeta = normalizeAnthropicBeta(facts.payload.anthropicBeta, body);
    const back = await scope.next({
      ...facts,
      'http.headers': headers,
      'copilot.rawModelId': rawModel.id,
      payload: { body, anthropicBeta },
    });

    if (back.outcome.kind !== 'stream' || (!stampFast && !shouldExposeOmitted)) {
      return back;
    }

    const wrappedStream = scope.wrapStream(
      back.outcome.stream,
      async function* (inner, producer) {
        const cursor = producer.read(inner);
        for await (const frame of cursor) {
          if (!frame.ok) {
            yield frame;
            return;
          }
          let event: AnthropicMessagesStreamEventEx | undefined = frame.value;
          if (shouldExposeOmitted) {
            event = omitThinkingTextFromEvent(event);
            if (event === undefined) continue;
          }
          if (stampFast) {
            event = stampFastSpeedOnEvent(event);
          }
          yield { ok: true, value: event };
        }
      },
    );

    return {
      ...back,
      outcome: { kind: 'stream', stream: wrappedStream },
    };
  },
});
