import {
  allocateLoweredCustomToolName,
  buildCustomToolInputSchema,
  CustomToolLoweringError,
  unwrapCustomToolInput,
  wrapCustomToolInput,
  type CustomToolFormatSpec,
} from '../custom-tool.ts';
import {
  isOpenAIChatCompletionsErrorEvent,
  isOpenAIChatCompletionsTerminalFinishReason,
  type OpenAIChatCompletionsAssistantDeltaEx,
  type OpenAIChatCompletionsCustomTool,
  type OpenAIChatCompletionsFunctionTool,
  type OpenAIChatCompletionsMessageEx,
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsStreamEvent,
  type OpenAIChatCompletionsStreamEventEx,
  type OpenAIChatCompletionsTool,
  type OpenAIChatCompletionsToolCallDeltaEx,
  type OpenAIChatCompletionsToolCallEx,
  type OpenAIChatCompletionsToolChoice,
} from '@floway-dev/protocols/openai-chat-completions';

// Lowers OpenAI Chat Completions `type: "custom"` declarations, selectors,
// and assistant history calls onto single-string `{ input: string }`
// `function` tools, and restores native `type: "custom"` tool call deltas on
// egress.
// https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/chat/completions/completions.ts

const KNOWN_TOOL_CALL_DELTA_KEYS = new Set(['index', 'id', 'type', 'function', 'custom']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface LoweredChatCustomTool {
  readonly originalName: string;
  readonly wireName: string;
}

export interface OpenAIChatCompletionsCustomToolLoweringPlan {
  readonly loweredByOriginal: Map<string, LoweredChatCustomTool>;
  readonly originalByWire: Map<string, LoweredChatCustomTool>;
}

export type LowerOpenAIChatCompletionsCustomToolsResult =
  | { readonly kind: 'unchanged' }
  | {
    readonly kind: 'rewritten';
    readonly payload: OpenAIChatCompletionsPayloadEx;
    readonly plan: OpenAIChatCompletionsCustomToolLoweringPlan;
  }
  | {
    readonly kind: 'error';
    readonly message: string;
    readonly param: string;
  };

const hasCustomToolChoice = (choice: OpenAIChatCompletionsToolChoice | undefined): boolean => {
  if (!isRecord(choice)) return false;
  if (choice.type === 'custom') return true;
  if (choice.type === 'allowed_tools' && isRecord(choice.allowed_tools) && Array.isArray(choice.allowed_tools.tools)) {
    return choice.allowed_tools.tools.some(entry => isRecord(entry) && entry.type === 'custom');
  }
  return false;
};

const hasCustomToolSurface = (payload: OpenAIChatCompletionsPayloadEx): boolean =>
  (payload.tools?.some(tool => tool.type === 'custom') ?? false)
  || hasCustomToolChoice(payload.tool_choice)
  || payload.messages.some(message =>
    message.role === 'assistant'
    && (message.tool_calls?.some(call => call.type === 'custom') ?? false));

const parseChatCustomToolFormat = (
  format: OpenAIChatCompletionsCustomTool['custom']['format'] | null,
  path: string,
): CustomToolFormatSpec | undefined => {
  if (format === undefined || format === null) return undefined;
  if (!isRecord(format)) {
    throw new CustomToolLoweringError(`Invalid type for '${path}': expected an object.`, path);
  }
  if (format.type === 'text') return { type: 'text' };
  if (
    format.type === 'grammar'
    && isRecord(format.grammar)
    && typeof format.grammar.syntax === 'string'
    && typeof format.grammar.definition === 'string'
  ) {
    return { type: 'grammar', syntax: format.grammar.syntax, definition: format.grammar.definition };
  }
  throw new CustomToolLoweringError(`Cannot lower an unrecognized custom tool format at '${path}'.`, path);
};

const buildLoweringPlan = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsCustomToolLoweringPlan => {
  const functionNames = new Set<string>();
  const taken = new Set<string>();

  for (const fn of payload.functions ?? []) {
    functionNames.add(fn.name);
    taken.add(fn.name);
  }
  for (const tool of payload.tools ?? []) {
    if (tool.type === 'function') {
      functionNames.add(tool.function.name);
      taken.add(tool.function.name);
    } else if (tool.type === 'custom') {
      taken.add(tool.custom.name);
    }
  }
  for (const message of payload.messages) {
    if (message.role !== 'assistant') continue;
    if (message.function_call != null) {
      functionNames.add(message.function_call.name);
      taken.add(message.function_call.name);
    }
    for (const call of message.tool_calls ?? []) {
      if (call.type === 'function') {
        functionNames.add(call.function.name);
        taken.add(call.function.name);
      } else if (call.type === 'custom') {
        taken.add(call.custom.name);
      }
    }
  }

  const loweredByOriginal = new Map<string, LoweredChatCustomTool>();
  const originalByWire = new Map<string, LoweredChatCustomTool>();

  const allocateCustom = (name: string): LoweredChatCustomTool => {
    const existing = loweredByOriginal.get(name);
    if (existing !== undefined) return existing;
    const wireName = allocateLoweredCustomToolName(name, functionNames, taken);
    const entry: LoweredChatCustomTool = { originalName: name, wireName };
    loweredByOriginal.set(name, entry);
    originalByWire.set(wireName, entry);
    return entry;
  };

  for (const tool of payload.tools ?? []) {
    if (tool.type === 'custom') allocateCustom(tool.custom.name);
  }
  for (const message of payload.messages) {
    if (message.role !== 'assistant') continue;
    for (const call of message.tool_calls ?? []) {
      if (call.type === 'custom') allocateCustom(call.custom.name);
    }
  }

  return { loweredByOriginal, originalByWire };
};

const lowerTool = (
  tool: OpenAIChatCompletionsTool,
  index: number,
  plan: OpenAIChatCompletionsCustomToolLoweringPlan,
): OpenAIChatCompletionsTool => {
  if (tool.type !== 'custom') return tool;
  const entry = plan.loweredByOriginal.get(tool.custom.name)!;
  const parsedFormat = parseChatCustomToolFormat(tool.custom.format, `tools[${index}].custom.format`);
  const lowered: OpenAIChatCompletionsFunctionTool = {
    type: 'function',
    function: {
      name: entry.wireName,
      ...(tool.custom.description === undefined ? {} : { description: tool.custom.description }),
      parameters: buildCustomToolInputSchema(parsedFormat),
      strict: false,
    },
  };
  return lowered;
};

const lowerToolChoice = (
  choice: OpenAIChatCompletionsToolChoice,
  plan: OpenAIChatCompletionsCustomToolLoweringPlan,
): OpenAIChatCompletionsToolChoice => {
  if (!isRecord(choice)) return choice;
  const lowerSelector = (selector: Record<string, unknown>): Record<string, unknown> => {
    if (selector.type !== 'custom' || !isRecord(selector.custom) || typeof selector.custom.name !== 'string') {
      return selector;
    }
    const { custom, ...rest } = selector;
    const wireName = plan.loweredByOriginal.get(custom.name as string)?.wireName ?? (custom.name as string);
    return { ...rest, type: 'function', function: { name: wireName } };
  };
  if (choice.type === 'allowed_tools' && isRecord(choice.allowed_tools) && Array.isArray(choice.allowed_tools.tools)) {
    return {
      ...choice,
      allowed_tools: {
        ...choice.allowed_tools,
        tools: choice.allowed_tools.tools.map(entry => (isRecord(entry) ? lowerSelector(entry) : entry)),
      },
    } as OpenAIChatCompletionsToolChoice;
  }
  return lowerSelector(choice) as OpenAIChatCompletionsToolChoice;
};

const lowerMessage = (
  message: OpenAIChatCompletionsMessageEx,
  plan: OpenAIChatCompletionsCustomToolLoweringPlan,
): OpenAIChatCompletionsMessageEx => {
  if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) return message;
  if (!message.tool_calls.some(call => call.type === 'custom')) return message;
  const toolCalls: OpenAIChatCompletionsToolCallEx[] = message.tool_calls.map(call => {
    if (call.type !== 'custom') return call;
    const entry = plan.loweredByOriginal.get(call.custom.name)!;
    const { type: _type, custom, ...rest } = call;
    return {
      ...rest,
      type: 'function',
      function: {
        name: entry.wireName,
        arguments: wrapCustomToolInput(custom.input),
      },
    };
  });
  return { ...message, tool_calls: toolCalls };
};

export const lowerOpenAIChatCompletionsCustomTools = (
  payload: OpenAIChatCompletionsPayloadEx,
): LowerOpenAIChatCompletionsCustomToolsResult => {
  if (!hasCustomToolSurface(payload)) {
    return { kind: 'unchanged' };
  }

  const plan = buildLoweringPlan(payload);
  try {
    const rewrittenPayload: OpenAIChatCompletionsPayloadEx = {
      ...payload,
      ...(Array.isArray(payload.tools) ? { tools: payload.tools.map((tool, index) => lowerTool(tool, index, plan)) } : {}),
      ...(payload.tool_choice === undefined ? {} : { tool_choice: lowerToolChoice(payload.tool_choice, plan) }),
      messages: payload.messages.map(message => lowerMessage(message, plan)),
    };
    return { kind: 'rewritten', payload: rewrittenPayload, plan };
  } catch (error) {
    if (error instanceof CustomToolLoweringError) {
      return { kind: 'error', message: error.message, param: error.param };
    }
    throw error;
  }
};

interface TrackedChatCustomCall {
  readonly toolIndex: number;
  readonly entry: LoweredChatCustomTool;
  bufferedArguments: string;
  flushed: boolean;
}

interface ChoiceRestoreState {
  readonly tracked: Map<number, TrackedChatCustomCall>;
  readonly passthrough: Set<number>;
  readonly unresolved: Map<number, OpenAIChatCompletionsToolCallDeltaEx[]>;
  lastEnvelope?: Omit<OpenAIChatCompletionsStreamEvent, 'choices' | 'usage'>;
}

const collectToolCallExtras = (call: OpenAIChatCompletionsToolCallDeltaEx): Record<string, unknown> => {
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(call)) {
    if (!KNOWN_TOOL_CALL_DELTA_KEYS.has(key)) extras[key] = value;
  }
  return extras;
};

const deltaHasOtherFields = (delta: OpenAIChatCompletionsAssistantDeltaEx): boolean =>
  Object.keys(delta).some(key => key !== 'tool_calls' && delta[key] !== undefined);

const choiceHasOtherFields = (
  choice: OpenAIChatCompletionsStreamEvent['choices'][number],
  delta: OpenAIChatCompletionsAssistantDeltaEx,
): boolean =>
  deltaHasOtherFields(delta)
  || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)
  || choice.logprobs != null
  || isOpenAIChatCompletionsTerminalFinishReason(choice.finish_reason);

export interface OpenAIChatCompletionsCustomToolStreamRestorer {
  readonly push: (event: OpenAIChatCompletionsStreamEventEx) => OpenAIChatCompletionsStreamEventEx[];
  readonly flush: () => OpenAIChatCompletionsStreamEventEx[];
}

export const createOpenAIChatCompletionsCustomToolStreamRestorer = (
  plan: OpenAIChatCompletionsCustomToolLoweringPlan,
): OpenAIChatCompletionsCustomToolStreamRestorer => {
  const choiceStates = new Map<number, ChoiceRestoreState>();

  const stateForChoice = (index: number): ChoiceRestoreState => {
    let state = choiceStates.get(index);
    if (state === undefined) {
      state = { tracked: new Map(), passthrough: new Set(), unresolved: new Map() };
      choiceStates.set(index, state);
    }
    return state;
  };

  const buildOpeningDelta = (
    toolIndex: number,
    entry: LoweredChatCustomTool,
    id: string | undefined,
    extras: Record<string, unknown>,
  ): OpenAIChatCompletionsToolCallDeltaEx => ({
    ...extras,
    index: toolIndex,
    ...(id === undefined ? {} : { id }),
    type: 'custom',
    custom: { name: entry.originalName, input: '' },
  });

  const drainUnflushedCustomDeltas = (state: ChoiceRestoreState): OpenAIChatCompletionsToolCallDeltaEx[] => {
    const out: OpenAIChatCompletionsToolCallDeltaEx[] = [];
    for (const [, unresolvedList] of [...state.unresolved.entries()].toSorted(([a], [b]) => a - b)) {
      out.push(...unresolvedList);
    }
    state.unresolved.clear();

    for (const [, tracked] of [...state.tracked.entries()].toSorted(([a], [b]) => a - b)) {
      if (tracked.flushed) continue;
      tracked.flushed = true;
      const unwrapped = unwrapCustomToolInput(tracked.bufferedArguments);
      if (unwrapped !== '') {
        out.push({
          index: tracked.toolIndex,
          custom: { input: unwrapped },
        });
      }
    }
    return out;
  };

  const push = (event: OpenAIChatCompletionsStreamEventEx): OpenAIChatCompletionsStreamEventEx[] => {
    if (isOpenAIChatCompletionsErrorEvent(event)) return [event];
    if (!Array.isArray(event.choices) || event.choices.length === 0) return [event];

    const { usage: _usage, choices: _choices, ...envelope } = event;
    const preFinishChoices: OpenAIChatCompletionsStreamEvent['choices'] = [];
    const mainChoices: OpenAIChatCompletionsStreamEvent['choices'] = [];
    let mutated = false;

    for (const choice of event.choices) {
      const state = stateForChoice(choice.index);
      state.lastEnvelope = envelope;
      const rawDelta = choice.delta as OpenAIChatCompletionsAssistantDeltaEx | undefined;
      const rawToolCalls = rawDelta?.tool_calls;
      const isTerminal = isOpenAIChatCompletionsTerminalFinishReason(choice.finish_reason);

      let nextToolCalls: OpenAIChatCompletionsToolCallDeltaEx[] | undefined;
      let toolCallsChanged = false;

      if (Array.isArray(rawToolCalls) && rawToolCalls.length > 0) {
        const emittedCalls: OpenAIChatCompletionsToolCallDeltaEx[] = [];

        for (const call of rawToolCalls) {
          const toolIndex = call.index;

          if (state.passthrough.has(toolIndex)) {
            emittedCalls.push(call);
            continue;
          }

          const existing = state.tracked.get(toolIndex);
          if (existing !== undefined) {
            toolCallsChanged = true;
            if (typeof call.function?.arguments === 'string') {
              existing.bufferedArguments += call.function.arguments;
            }
            const extras = collectToolCallExtras(call);
            if (call.id !== undefined || Object.keys(extras).length > 0) {
              emittedCalls.push({
                ...extras,
                index: toolIndex,
                ...(call.id === undefined ? {} : { id: call.id }),
              });
            }
            continue;
          }

          if (call.type === 'custom' || call.custom !== undefined) {
            state.passthrough.add(toolIndex);
            emittedCalls.push(call);
            continue;
          }

          const priorUnresolved = state.unresolved.get(toolIndex);
          const name = typeof call.function?.name === 'string' && call.function.name !== ''
            ? call.function.name
            : undefined;

          if (name === undefined) {
            toolCallsChanged = true;
            if (priorUnresolved !== undefined) {
              priorUnresolved.push(call);
            } else {
              state.unresolved.set(toolIndex, [call]);
            }
            continue;
          }

          const match = plan.originalByWire.get(name);
          if (match === undefined) {
            state.passthrough.add(toolIndex);
            if (priorUnresolved !== undefined) {
              toolCallsChanged = true;
              state.unresolved.delete(toolIndex);
              emittedCalls.push(...priorUnresolved, call);
            } else {
              emittedCalls.push(call);
            }
            continue;
          }

          toolCallsChanged = true;
          const combined = priorUnresolved !== undefined ? [...priorUnresolved, call] : [call];
          state.unresolved.delete(toolIndex);
          let id: string | undefined;
          let bufferedArguments = '';
          const extras: Record<string, unknown> = {};
          for (const part of combined) {
            if (part.id !== undefined) id = part.id;
            if (typeof part.function?.arguments === 'string') bufferedArguments += part.function.arguments;
            Object.assign(extras, collectToolCallExtras(part));
          }
          state.tracked.set(toolIndex, {
            toolIndex,
            entry: match,
            bufferedArguments,
            flushed: false,
          });
          emittedCalls.push(buildOpeningDelta(toolIndex, match, id, extras));
        }

        if (toolCallsChanged) {
          mutated = true;
          nextToolCalls = emittedCalls;
        }
      }

      const nextDelta: OpenAIChatCompletionsAssistantDeltaEx = toolCallsChanged
        ? (() => {
            const { tool_calls: _dropped, ...restDelta } = rawDelta!;
            return nextToolCalls !== undefined && nextToolCalls.length > 0
              ? { ...restDelta, tool_calls: nextToolCalls }
              : restDelta;
          })()
        : (rawDelta ?? {});

      if (isTerminal) {
        const flushed = drainUnflushedCustomDeltas(state);
        if (flushed.length > 0) {
          mutated = true;
          const openingNonTerminal: OpenAIChatCompletionsToolCallDeltaEx[] = nextDelta.tool_calls ?? [];
          // Merge flushed custom inputs into any same-index opening delta from this chunk
          // so one `tool_calls` array never emits two entries with the same index.
          const mergedToolCalls: OpenAIChatCompletionsToolCallDeltaEx[] = [...openingNonTerminal];
          for (const flushedCall of flushed) {
            const existingIdx = mergedToolCalls.findIndex(
              entry => entry.index === flushedCall.index && entry.custom !== undefined && flushedCall.custom !== undefined,
            );
            if (existingIdx !== -1) {
              const existing = mergedToolCalls[existingIdx]!;
              mergedToolCalls[existingIdx] = {
                ...existing,
                custom: {
                  ...existing.custom,
                  input: `${existing.custom?.input ?? ''}${flushedCall.custom?.input ?? ''}`,
                },
              };
            } else {
              mergedToolCalls.push(flushedCall);
            }
          }
          if (openingNonTerminal.length > 0 || deltaHasOtherFields(nextDelta)) {
            const { tool_calls: _prevCalls, ...otherDeltaFields } = nextDelta;
            preFinishChoices.push({
              ...choice,
              delta: {
                ...otherDeltaFields,
                tool_calls: mergedToolCalls,
              },
              finish_reason: null,
              logprobs: null,
            });
            mainChoices.push({
              ...choice,
              delta: {},
            });
          } else {
            preFinishChoices.push({
              index: choice.index,
              delta: { tool_calls: mergedToolCalls },
              finish_reason: null,
              logprobs: null,
            });
            mainChoices.push(toolCallsChanged ? { ...choice, delta: nextDelta } : choice);
          }
          continue;
        }
      }

      const nextChoice = toolCallsChanged ? { ...choice, delta: nextDelta } : choice;
      if (!toolCallsChanged || choiceHasOtherFields(nextChoice, nextDelta)) {
        mainChoices.push(nextChoice);
      }
    }

    if (!mutated) return [event];

    const out: OpenAIChatCompletionsStreamEventEx[] = [];
    if (preFinishChoices.length > 0) {
      out.push({
        ...envelope,
        choices: preFinishChoices,
      });
    }
    if (mainChoices.length > 0 || event.usage != null) {
      out.push({
        ...event,
        choices: mainChoices,
      });
    }
    return out;
  };

  const flush = (): OpenAIChatCompletionsStreamEventEx[] => {
    const out: OpenAIChatCompletionsStreamEventEx[] = [];
    for (const [choiceIndex, state] of [...choiceStates.entries()].toSorted(([a], [b]) => a - b)) {
      const flushed = drainUnflushedCustomDeltas(state);
      if (flushed.length === 0 || state.lastEnvelope === undefined) continue;
      out.push({
        ...state.lastEnvelope,
        choices: [{
          index: choiceIndex,
          delta: { tool_calls: flushed },
          finish_reason: null,
          logprobs: null,
        }],
      });
    }
    return out;
  };

  return { push, flush };
};
