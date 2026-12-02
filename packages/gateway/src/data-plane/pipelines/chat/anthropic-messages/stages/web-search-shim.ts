import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  GatewaySubRequestEntries,
} from '../../../common/facts.ts';
import { anthropicInternalErrorPayload } from '../../../common/lib/errors.ts';
import type {
  WebSearchBackend,
  WebSearchBackendName,
} from '../../../common/lib/web-search-types.ts';
import { createSubRequestServices, type GatewayServices } from '../../../common/services.ts';
import { resolveConfiguredWebSearchBackend } from '../../../search/local-web-search/lib/backend.ts';
import { loadWebSearchConfig } from '../../../search/local-web-search/lib/config.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { estimateJsonValueBytes } from '../../common/lib/json-bytes.ts';
import { anthropicLocalProtocolError } from '../../common/lib/protocol-errors.ts';
import {
  ANTHROPIC_WEB_SEARCH_TOOL_NAME,
  buildNativeWebSearchErrorResultBlock,
  buildNativeWebSearchResultBlockFromBackendResult,
  buildNativeWebSearchServerToolUseBlock,
  EMPTY_MESSAGES_USAGE_DELTA,
  MAX_ANTHROPIC_WEB_SEARCH_QUERY_LENGTH,
  prepareAnthropicMessagesWebSearchShimRequest,
  rewriteResponseCitationToNative,
  type AnthropicMessagesWebSearchShimState,
} from '../lib/web-search-shim.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { required, type ProducerScope, type Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject, type ProtocolStreamError } from '@floway-dev/protocols/common';
import {
  toInternalDebugError,
  type AnthropicMessagesRequestPayload,
  type UpstreamOutcome,
} from '@floway-dev/upstream';

const DEFAULT_MAX_WEB_SEARCH_BUFFER_BYTES = 16 * 1024 * 1024;

type ActiveBlock =
  | { readonly kind: 'passthrough'; readonly downstreamIndex: number }
  | { readonly kind: 'text'; readonly downstreamIndex: number }
  | {
    readonly kind: 'web-search-tool-use';
    readonly upstreamToolUseId: string;
    readonly serverToolUseIndex: number;
    readonly resultIndex: number;
    inputJson: string;
  };

interface ShimStreamingState {
  downstreamIndexOffset: number;
  currentSearchUseCount: number;
  executedSearchCount: number;
  interceptedSearches: number;
  hasRemainingClientToolUse: boolean;
}

interface ActiveBackend {
  readonly backendName: WebSearchBackendName;
  readonly impl: WebSearchBackend;
}

const rewriteContentBlockStartCitations = (
  event: Extract<AnthropicMessagesStreamEventEx, { type: 'content_block_start' }>,
  state: AnthropicMessagesWebSearchShimState,
): Extract<AnthropicMessagesStreamEventEx, { type: 'content_block_start' }> => {
  if (event.content_block.type !== 'text' || !event.content_block.citations?.length) {
    return event;
  }
  return {
    ...event,
    content_block: {
      ...event.content_block,
      citations: event.content_block.citations.map(citation => rewriteResponseCitationToNative(citation, state)),
    },
  };
};

const rewriteContentBlockDeltaCitations = (
  event: Extract<AnthropicMessagesStreamEventEx, { type: 'content_block_delta' }>,
  state: AnthropicMessagesWebSearchShimState,
): Extract<AnthropicMessagesStreamEventEx, { type: 'content_block_delta' }> => {
  if (event.delta.type === 'citations_delta') {
    return {
      ...event,
      delta: { type: 'citations_delta', citation: rewriteResponseCitationToNative(event.delta.citation, state) },
    };
  }
  return event;
};

export interface CreateAnthropicMessagesWebSearchShimStageOptions {
  readonly subRequests: Pick<GatewaySubRequestEntries, 'localWebSearchQuery'>;
  readonly maxBufferBytes?: number;
}

export const createAnthropicMessagesWebSearchShimStage = (
  options: CreateAnthropicMessagesWebSearchShimStageOptions,
) => {
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_WEB_SEARCH_BUFFER_BYTES;

  return chatOperationFacts<'anthropicMessages'>().defineStage({
    name: 'anthropic-messages:web-search-shim',
    through: {
      request: {
        needs: {
          auth: required<GatewayAuth>(),
          candidate: required<ModelCandidate>(),
          payload: required<AnthropicMessagesRequestPayload>(),
          targetApi: required<ChatTargetApi>(),
        },
        provides: {
          payload: required<AnthropicMessagesRequestPayload>(),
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
      if (
        facts.targetApi === 'anthropicMessages'
        && !facts.candidate.model.enabledFlags.includes('anthropic-messages-web-search-shim')
      ) {
        return await scope.next(facts);
      }

      const prepared = prepareAnthropicMessagesWebSearchShimRequest(facts.payload.body);
      if (prepared.type === 'invalid-request') {
        return {
          http: null,
          outcome: {
            kind: 'error',
            error: anthropicLocalProtocolError(400, 'invalid_request_error', prepared.message),
          },
        };
      }
      if (prepared.state.mode === 'inactive') {
        return await scope.next(facts);
      }

      let activeBackend: ActiveBackend | undefined;
      if (prepared.state.mode === 'active') {
        const config = await loadWebSearchConfig(scope.services.gatewayRepo);
        const configured = resolveConfiguredWebSearchBackend(config);
        if (configured.type !== 'enabled') {
          const message = configured.type === 'disabled'
            ? 'Native Anthropic Messages web search requires an enabled search backend.'
            : `Native Anthropic Messages web search is missing the configured ${configured.backend} credential.`;
          return {
            http: null,
            outcome: {
              kind: 'error',
              error: {
                source: 'local',
                status: 500,
                body: anthropicInternalErrorPayload(toInternalDebugError(new Error(message))),
              },
            },
          };
        }
        activeBackend = { backendName: configured.backend, impl: configured.impl };
      }

      const back = await scope.next({
        ...facts,
        payload: {
          ...facts.payload,
          body: prepared.payload,
        },
      });
      if (back.outcome.kind !== 'stream') return back;

      const state = prepared.state;
      const auth = facts.auth;

      const stream = scope.wrapStream<
        AnthropicMessagesStreamEventEx,
        ProtocolStreamError<HttpStreamError>,
        AnthropicMessagesStreamEventEx,
        ProtocolStreamError<HttpStreamError>
      >(back.outcome.stream, async function* (inner, producer) {
        const cursor = producer.read(inner);
        const shimState: ShimStreamingState = {
          downstreamIndexOffset: 0,
          currentSearchUseCount: state.priorSearchUseCount,
          executedSearchCount: 0,
          interceptedSearches: 0,
          hasRemainingClientToolUse: false,
        };
        const activeBlocks = new Map<number, ActiveBlock>();
        let activeWebSearchIndex: number | undefined;
        let deferredEvents: AnthropicMessagesStreamEventEx[] = [];
        let deferredBytes = 0;

        const runWebSearchStop = async function* (
          block: Extract<ActiveBlock, { kind: 'web-search-tool-use' }>,
          activeState: Extract<AnthropicMessagesWebSearchShimState, { mode: 'active' }>,
          backend: ActiveBackend,
          runScope: ProducerScope<GatewayServices>,
        ): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>, boolean> {
          const parsedInput = (() => {
            if (block.inputJson === '') return null;
            try {
              const parsed = JSON.parse(block.inputJson) as unknown;
              return isJsonObject(parsed) ? parsed : null;
            } catch {
              return null;
            }
          })();
          const query = parsedInput && typeof parsedInput.query === 'string' ? parsedInput.query.trim() : null;

          shimState.interceptedSearches += 1;

          yield {
            ok: true,
            value: {
              type: 'content_block_start',
              index: block.serverToolUseIndex,
              content_block: buildNativeWebSearchServerToolUseBlock(block.upstreamToolUseId, query ?? ''),
            },
          };
          yield {
            ok: true,
            value: { type: 'content_block_stop', index: block.serverToolUseIndex },
          };

          const resultBlock = await (async () => {
            if (activeState.maxUses !== undefined && shimState.currentSearchUseCount >= activeState.maxUses) {
              return buildNativeWebSearchErrorResultBlock(block.upstreamToolUseId, 'max_uses_exceeded');
            }
            if (!query || query.length === 0) {
              return buildNativeWebSearchErrorResultBlock(block.upstreamToolUseId, 'invalid_tool_input');
            }
            if (query.length > MAX_ANTHROPIC_WEB_SEARCH_QUERY_LENGTH) {
              return buildNativeWebSearchErrorResultBlock(block.upstreamToolUseId, 'query_too_long');
            }

            shimState.executedSearchCount += 1;
            shimState.currentSearchUseCount += 1;

            if (runScope.signal.aborted) return null;

            const call = runScope.run(
              options.subRequests.localWebSearchQuery,
              {
                auth,
                backend: backend.impl,
                backendName: backend.backendName,
                request: {
                  query,
                  ...(activeState.allowedDomains !== undefined ? { allowedDomains: activeState.allowedDomains } : {}),
                  ...(activeState.blockedDomains !== undefined ? { blockedDomains: activeState.blockedDomains } : {}),
                  ...(activeState.userLocation !== undefined ? { userLocation: activeState.userLocation } : {}),
                },
              },
              { services: createSubRequestServices(runScope.services) },
            );
            let disposed = false;
            try {
              const answer = await call;
              disposed = true;
              runScope.discard(call);
              if (answer.result.type === 'error' && runScope.signal.aborted) return null;
              return buildNativeWebSearchResultBlockFromBackendResult(answer.result, block.upstreamToolUseId);
            } catch (error) {
              if (!disposed) {
                disposed = true;
                runScope.abort(call, error).discard();
              }
              throw error;
            }
          })();

          if (resultBlock === null) return false;

          yield {
            ok: true,
            value: {
              type: 'content_block_start',
              index: block.resultIndex,
              content_block: {
                type: 'web_search_tool_result',
                tool_use_id: resultBlock.tool_use_id,
                content: resultBlock.content,
              },
            },
          };
          yield {
            ok: true,
            value: { type: 'content_block_stop', index: block.resultIndex },
          };

          shimState.downstreamIndexOffset += 1;
          return true;
        };

        const processEvent = async function* (
          event: AnthropicMessagesStreamEventEx,
        ): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>, boolean> {
          if (activeWebSearchIndex !== undefined) {
            const belongsToSearch = (event.type === 'content_block_delta' || event.type === 'content_block_stop')
              && event.index === activeWebSearchIndex;
            if (!belongsToSearch && event.type !== 'error' && event.type !== 'ping') {
              deferredBytes += estimateJsonValueBytes(event, maxBufferBytes - deferredBytes + 1);
              if (deferredBytes > maxBufferBytes) {
                yield {
                  ok: false,
                  error: {
                    kind: 'protocol',
                    cause: new Error('Anthropic Messages web-search buffer exceeded maximum size.'),
                  },
                };
                return false;
              }
              deferredEvents.push(event);
              return true;
            }
          }

          if (event.type === 'content_block_start') {
            if (activeBlocks.has(event.index)) {
              yield {
                ok: false,
                error: {
                  kind: 'protocol',
                  cause: new Error(`upstream Anthropic Messages SSE opened content block ${event.index} twice.`),
                },
              };
              return false;
            }
            const downstreamBase = event.index + shimState.downstreamIndexOffset;

            if (
              state.mode === 'active'
              && event.content_block.type === 'tool_use'
              && event.content_block.name === ANTHROPIC_WEB_SEARCH_TOOL_NAME
            ) {
              activeBlocks.set(event.index, {
                kind: 'web-search-tool-use',
                upstreamToolUseId: event.content_block.id,
                serverToolUseIndex: downstreamBase,
                resultIndex: downstreamBase + 1,
                inputJson: '',
              });
              activeWebSearchIndex = event.index;
              return true;
            }

            if (event.content_block.type === 'text') {
              activeBlocks.set(event.index, { kind: 'text', downstreamIndex: downstreamBase });
              yield { ok: true, value: { ...rewriteContentBlockStartCitations(event, state), index: downstreamBase } };
              return true;
            }

            if (event.content_block.type === 'tool_use') {
              shimState.hasRemainingClientToolUse = true;
            }
            activeBlocks.set(event.index, { kind: 'passthrough', downstreamIndex: downstreamBase });
            yield { ok: true, value: { ...event, index: downstreamBase } };
            return true;
          }

          if (event.type === 'content_block_delta') {
            const activeBlock = activeBlocks.get(event.index);
            if (activeBlock === undefined) {
              yield {
                ok: false,
                error: {
                  kind: 'protocol',
                  cause: new Error(`upstream Anthropic Messages SSE emitted content_block_delta for unopened block ${event.index}.`),
                },
              };
              return false;
            }

            if (activeBlock.kind === 'web-search-tool-use') {
              if (event.delta.type === 'input_json_delta') {
                if (activeBlock.inputJson.length + event.delta.partial_json.length > maxBufferBytes) {
                  yield {
                    ok: false,
                    error: {
                      kind: 'protocol',
                      cause: new Error('Anthropic Messages web-search input buffer exceeded maximum size.'),
                    },
                  };
                  return false;
                }
                activeBlock.inputJson += event.delta.partial_json;
              }
              return true;
            }

            if (activeBlock.kind === 'text') {
              yield {
                ok: true,
                value: { ...rewriteContentBlockDeltaCitations(event, state), index: activeBlock.downstreamIndex },
              };
              return true;
            }

            yield { ok: true, value: { ...event, index: activeBlock.downstreamIndex } };
            return true;
          }

          if (event.type === 'content_block_stop') {
            const activeBlock = activeBlocks.get(event.index);
            if (activeBlock === undefined) {
              yield {
                ok: false,
                error: {
                  kind: 'protocol',
                  cause: new Error(`upstream Anthropic Messages SSE emitted content_block_stop for unopened block ${event.index}.`),
                },
              };
              return false;
            }

            if (activeBlock.kind === 'web-search-tool-use') {
              if (state.mode !== 'active' || activeBackend === undefined) {
                throw new Error('web-search shim entered intercept path without active state.');
              }
              const ok = yield* runWebSearchStop(activeBlock, state, activeBackend, producer);
              activeBlocks.delete(event.index);
              activeWebSearchIndex = undefined;
              if (!ok) return false;

              const resume = deferredEvents;
              deferredEvents = [];
              deferredBytes = 0;
              for (const deferred of resume) {
                const continued = yield* processEvent(deferred);
                if (!continued) return false;
              }
              return true;
            }

            yield { ok: true, value: { type: 'content_block_stop', index: activeBlock.downstreamIndex } };
            activeBlocks.delete(event.index);
            return true;
          }

          if (event.type === 'message_delta') {
            const interceptedAny = shimState.interceptedSearches > 0;
            const baseUsage = event.usage ?? EMPTY_MESSAGES_USAGE_DELTA;
            const newUsage = shimState.executedSearchCount > 0
              ? {
                  ...baseUsage,
                  server_tool_use: {
                    web_search_requests: shimState.executedSearchCount,
                    web_fetch_requests: baseUsage.server_tool_use?.web_fetch_requests ?? 0,
                  },
                }
              : baseUsage;
            yield {
              ok: true,
              value: {
                type: 'message_delta',
                delta: interceptedAny
                  ? { ...event.delta, stop_reason: shimState.hasRemainingClientToolUse ? 'tool_use' : 'pause_turn' }
                  : event.delta,
                usage: newUsage,
              },
            };
            return true;
          }

          if (event.type === 'error') {
            deferredEvents = [];
            deferredBytes = 0;
            activeWebSearchIndex = undefined;
            yield { ok: true, value: event };
            return false;
          }

          yield { ok: true, value: event };
          return true;
        };

        try {
          for await (const item of cursor) {
            if (!item.ok) {
              deferredEvents = [];
              yield item;
              return;
            }
            const ok = yield* processEvent(item.value);
            if (!ok) {
              return;
            }
          }

          if (activeWebSearchIndex !== undefined || deferredEvents.length > 0) {
            yield {
              ok: false,
              error: {
                kind: 'protocol',
                cause: new Error('intercepted web search ended before its content block closed.'),
              },
            };
          }
        } finally {
          cursor.discard();
        }
      });

      return {
        ...back,
        outcome: { kind: 'stream', stream },
      };
    },
  });
};
