import {
  allocateLoweredCustomToolName,
  buildCustomToolInputSchema,
  CustomToolLoweringError,
  unwrapCustomToolInput,
  wrapCustomToolInput,
  type CustomToolFormatSpec,
} from '../custom-tool.ts';
import type {
  LoweringStreamRestorer,
  LowerRequestResult,
} from '../types.ts';
import { isJsonObject, isLazyText, readSafeJsonInteger, type TextValue } from '@floway-dev/json-shared';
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

interface OpenAIChatCompletionsCustomToolLoweringPlan {
  readonly originalByWire: ReadonlyMap<string, string>;
}

export type LowerOpenAIChatCompletionsCustomToolsResult<TText extends TextValue = string> = LowerRequestResult<
  OpenAIChatCompletionsPayloadEx<TText>,
  OpenAIChatCompletionsStreamEventEx
>;

const hasCustomToolChoice = (choice: OpenAIChatCompletionsToolChoice | undefined): boolean => {
  if (!isJsonObject(choice)) return false;
  if (choice.type === 'custom') return true;
  if (choice.type === 'allowed_tools' && isJsonObject(choice.allowed_tools) && Array.isArray(choice.allowed_tools.tools)) {
    return choice.allowed_tools.tools.some(entry => isJsonObject(entry) && entry.type === 'custom');
  }
  return false;
};

const hasCustomToolSurface = (payload: OpenAIChatCompletionsPayloadEx<TextValue>): boolean =>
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
  if (!isJsonObject(format)) {
    throw new CustomToolLoweringError(`Invalid type for '${path}': expected an object.`, path);
  }
  if (format.type === 'text') return { type: 'text' };
  if (
    format.type === 'grammar'
    && isJsonObject(format.grammar)
    && typeof format.grammar.syntax === 'string'
    && typeof format.grammar.definition === 'string'
  ) {
    return { type: 'grammar', syntax: format.grammar.syntax, definition: format.grammar.definition };
  }
  throw new CustomToolLoweringError(`Cannot lower an unrecognized custom tool format at '${path}'.`, path);
};

const buildLoweringPlan = (payload: OpenAIChatCompletionsPayloadEx<TextValue>): {
  readonly wireByOriginal: Map<string, string>;
  readonly declaredFunctionNames: Set<string>;
  readonly plan: OpenAIChatCompletionsCustomToolLoweringPlan;
} => {
  const functionNames = new Set<string>();
  const declaredFunctionNames = new Set<string>();
  const customNames = new Set<string>();

  for (const fn of payload.functions ?? []) {
    functionNames.add(fn.name);
    declaredFunctionNames.add(fn.name);
  }
  for (const tool of payload.tools ?? []) {
    if (tool.type === 'function') {
      functionNames.add(tool.function.name);
      declaredFunctionNames.add(tool.function.name);
    } else if (tool.type === 'custom') {
      customNames.add(tool.custom.name);
    }
  }
  for (const message of payload.messages) {
    if (message.role !== 'assistant') continue;
    if (message.function_call != null) functionNames.add(message.function_call.name);
    for (const call of message.tool_calls ?? []) {
      if (call.type === 'function') functionNames.add(call.function.name);
      else if (call.type === 'custom') customNames.add(call.custom.name);
    }
  }

  const taken = new Set<string>([...functionNames, ...customNames]);
  const wireByOriginal = new Map<string, string>();
  const originalByWire = new Map<string, string>();
  for (const name of customNames) {
    const wireName = allocateLoweredCustomToolName(name, functionNames, taken);
    wireByOriginal.set(name, wireName);
    originalByWire.set(wireName, name);
  }

  return { wireByOriginal, declaredFunctionNames, plan: { originalByWire } };
};

const lowerTool = (
  tool: OpenAIChatCompletionsTool,
  index: number,
  wireByOriginal: ReadonlyMap<string, string>,
): OpenAIChatCompletionsTool => {
  if (tool.type !== 'custom') return tool;
  const wireName = wireByOriginal.get(tool.custom.name)!;
  const parsedFormat = parseChatCustomToolFormat(tool.custom.format, `tools[${index}].custom.format`);
  const lowered: OpenAIChatCompletionsFunctionTool = {
    type: 'function',
    function: {
      name: wireName,
      ...(tool.custom.description === undefined ? {} : { description: tool.custom.description }),
      parameters: buildCustomToolInputSchema(parsedFormat),
      strict: false,
    },
  };
  return lowered;
};

const lowerToolChoice = (
  choice: OpenAIChatCompletionsToolChoice,
  wireByOriginal: ReadonlyMap<string, string>,
  declaredFunctionNames: ReadonlySet<string>,
): OpenAIChatCompletionsToolChoice => {
  if (!isJsonObject(choice)) return choice;
  const lowerSelector = (selector: Record<string, unknown>, path: string): Record<string, unknown> => {
    if (selector.type !== 'custom' || !isJsonObject(selector.custom) || typeof selector.custom.name !== 'string') {
      return selector;
    }
    const { custom, ...rest } = selector;
    const name = custom.name as string;
    const wireName = wireByOriginal.get(name);
    if (wireName === undefined && declaredFunctionNames.has(name)) {
      throw new CustomToolLoweringError(
        `Cannot lower undeclared custom tool selector '${name}' because a function tool with the same name is declared.`,
        path,
      );
    }
    return { ...rest, type: 'function', function: { name: wireName ?? name } };
  };
  if (choice.type === 'allowed_tools' && isJsonObject(choice.allowed_tools) && Array.isArray(choice.allowed_tools.tools)) {
    return {
      ...choice,
      allowed_tools: {
        ...choice.allowed_tools,
        tools: choice.allowed_tools.tools.map((entry, index) =>
          isJsonObject(entry) ? lowerSelector(entry, `tool_choice.allowed_tools.tools[${index}]`) : entry),
      },
    } as OpenAIChatCompletionsToolChoice;
  }
  return lowerSelector(choice, 'tool_choice') as OpenAIChatCompletionsToolChoice;
};

const lowerMessage = <TText extends TextValue>(
  message: OpenAIChatCompletionsMessageEx<TText>,
  wireByOriginal: ReadonlyMap<string, string>,
): OpenAIChatCompletionsMessageEx<TText> => {
  if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) return message;
  if (!message.tool_calls.some(call => call.type === 'custom')) return message;
  const toolCalls: OpenAIChatCompletionsToolCallEx<TText>[] = message.tool_calls.map(call => {
    if (call.type !== 'custom') return call;
    const wireName = wireByOriginal.get(call.custom.name)!;
    const { type: _type, custom, ...rest } = call;
    if (isLazyText(custom.input)) {
      throw new TypeError('Custom tool call input contains spilled LazyText; unspill before lowering');
    }
    return {
      ...rest,
      type: 'function',
      function: {
        name: wireName,
        arguments: wrapCustomToolInput(custom.input),
      },
    };
  });
  return { ...message, tool_calls: toolCalls };
};

export const lowerOpenAIChatCompletionsCustomTools = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
): LowerOpenAIChatCompletionsCustomToolsResult<TText> => {
  if (!hasCustomToolSurface(payload)) {
    return { kind: 'unchanged' };
  }

  const { wireByOriginal, declaredFunctionNames, plan } = buildLoweringPlan(payload);
  try {
    const rewrittenPayload: OpenAIChatCompletionsPayloadEx<TText> = {
      ...payload,
      ...(Array.isArray(payload.tools) ? { tools: payload.tools.map((tool, index) => lowerTool(tool, index, wireByOriginal)) } : {}),
      ...(payload.tool_choice === undefined ? {} : { tool_choice: lowerToolChoice(payload.tool_choice, wireByOriginal, declaredFunctionNames) }),
      messages: payload.messages.map(message => lowerMessage(message, wireByOriginal)),
    };
    return {
      kind: 'rewritten',
      payload: rewrittenPayload,
      createStreamRestorer: () => createOpenAIChatCompletionsCustomToolStreamRestorer(plan),
    };
  } catch (error) {
    if (error instanceof CustomToolLoweringError) {
      return { kind: 'error', message: error.message, param: error.param };
    }
    throw error;
  }
};

interface TrackedChatCustomCall {
  bufferedArguments: string;
  flushed: boolean;
}

type StreamEnvelope = Omit<OpenAIChatCompletionsStreamEvent, 'choices' | 'usage'>;

interface ChoiceRestoreState {
  readonly tracked: Map<number, TrackedChatCustomCall>;
  readonly passthrough: Set<number>;
  readonly unresolved: Map<number, OpenAIChatCompletionsToolCallDeltaEx[]>;
  lastEnvelope: StreamEnvelope;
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

const drainUnflushedCustomDeltas = (state: ChoiceRestoreState): OpenAIChatCompletionsToolCallDeltaEx[] => {
  const out: OpenAIChatCompletionsToolCallDeltaEx[] = [];
  for (const [, unresolvedList] of [...state.unresolved.entries()].toSorted(([a], [b]) => a - b)) {
    out.push(...unresolvedList);
  }
  state.unresolved.clear();

  for (const [toolIndex, tracked] of [...state.tracked.entries()].toSorted(([a], [b]) => a - b)) {
    if (tracked.flushed) continue;
    tracked.flushed = true;
    const unwrapped = unwrapCustomToolInput(tracked.bufferedArguments);
    if (unwrapped !== '') {
      out.push({
        index: toolIndex,
        custom: { input: unwrapped },
      });
    }
  }
  return out;
};

const createOpenAIChatCompletionsCustomToolStreamRestorer = (
  plan: OpenAIChatCompletionsCustomToolLoweringPlan,
): LoweringStreamRestorer<OpenAIChatCompletionsStreamEventEx> => {
  const choiceStates = new Map<number, ChoiceRestoreState>();

  const stateForChoice = (index: number, envelope: StreamEnvelope): ChoiceRestoreState => {
    let state = choiceStates.get(index);
    if (state === undefined) {
      state = { tracked: new Map(), passthrough: new Set(), unresolved: new Map(), lastEnvelope: envelope };
      choiceStates.set(index, state);
    } else {
      state.lastEnvelope = envelope;
    }
    return state;
  };

  const push = (event: OpenAIChatCompletionsStreamEventEx): OpenAIChatCompletionsStreamEventEx[] => {
    if (isOpenAIChatCompletionsErrorEvent(event)) {
      choiceStates.clear();
      return [event];
    }
    if (!Array.isArray(event.choices) || event.choices.length === 0) return [event];

    const { usage: _usage, choices: _choices, ...envelope } = event;
    const preFinishChoices: OpenAIChatCompletionsStreamEvent['choices'] = [];
    const mainChoices: OpenAIChatCompletionsStreamEvent['choices'] = [];
    let mutated = false;

    for (const choice of event.choices) {
      const choiceIndex = readSafeJsonInteger(choice.index);
      if (choiceIndex === undefined || choiceIndex < 0) throw new RangeError(`Invalid Chat Completions choice index: ${String(choice.index)}`);
      const state = stateForChoice(choiceIndex, envelope);
      const rawDelta = choice.delta as OpenAIChatCompletionsAssistantDeltaEx | undefined;
      const rawToolCalls = rawDelta?.tool_calls;
      const isTerminal = isOpenAIChatCompletionsTerminalFinishReason(choice.finish_reason);

      let nextDelta: OpenAIChatCompletionsAssistantDeltaEx = rawDelta ?? {};
      let toolCallsChanged = false;

      if (Array.isArray(rawToolCalls) && rawToolCalls.length > 0) {
        const emittedCalls: OpenAIChatCompletionsToolCallDeltaEx[] = [];
        const passthroughCall = (
          toolIndex: number,
          call: OpenAIChatCompletionsToolCallDeltaEx,
          priorUnresolved: OpenAIChatCompletionsToolCallDeltaEx[] | undefined,
        ): void => {
          state.passthrough.add(toolIndex);
          if (priorUnresolved !== undefined) {
            toolCallsChanged = true;
            state.unresolved.delete(toolIndex);
            emittedCalls.push(...priorUnresolved, call);
          } else {
            emittedCalls.push(call);
          }
        };

        for (const call of rawToolCalls) {
          const toolIndex = readSafeJsonInteger(call.index);
          if (toolIndex === undefined || toolIndex < 0) throw new RangeError(`Invalid Chat Completions tool call index: ${String(call.index)}`);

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

          const priorUnresolved = state.unresolved.get(toolIndex);

          if (call.type === 'custom' || call.custom !== undefined) {
            passthroughCall(toolIndex, call, priorUnresolved);
            continue;
          }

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

          const originalName = plan.originalByWire.get(name);
          if (originalName === undefined) {
            passthroughCall(toolIndex, call, priorUnresolved);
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
            bufferedArguments,
            flushed: false,
          });
          emittedCalls.push({
            ...extras,
            index: toolIndex,
            ...(id === undefined ? {} : { id }),
            type: 'custom',
            custom: { name: originalName, input: '' },
          });
        }

        if (toolCallsChanged) {
          mutated = true;
          const { tool_calls: _dropped, ...restDelta } = rawDelta!;
          nextDelta = emittedCalls.length > 0
            ? { ...restDelta, tool_calls: emittedCalls }
            : restDelta;
        }
      }

      if (isTerminal) {
        const flushed = drainUnflushedCustomDeltas(state);
        if (flushed.length > 0) {
          mutated = true;
          const openingNonTerminal: OpenAIChatCompletionsToolCallDeltaEx[] = nextDelta.tool_calls ?? [];
          // Merge flushed custom inputs into any same-index custom or tracked-metadata
          // delta from this chunk so they become a single `tool_calls` entry.
          const mergedToolCalls: OpenAIChatCompletionsToolCallDeltaEx[] = [...openingNonTerminal];
          for (const flushedCall of flushed) {
            const flushedCustom = flushedCall.custom;
            if (flushedCustom !== undefined) {
              const existingIdx = mergedToolCalls.findIndex(entry => entry.index === flushedCall.index);
              if (existingIdx !== -1) {
                const existing = mergedToolCalls[existingIdx]!;
                mergedToolCalls[existingIdx] = {
                  ...existing,
                  custom: existing.custom !== undefined ? { ...existing.custom, ...flushedCustom } : flushedCustom,
                };
                continue;
              }
            }
            mergedToolCalls.push(flushedCall);
          }
          const hasPreFinishDelta = openingNonTerminal.length > 0 || deltaHasOtherFields(nextDelta);
          const { tool_calls: _prevCalls, ...otherDeltaFields } = nextDelta;
          preFinishChoices.push({
            index: choice.index,
            delta: hasPreFinishDelta
              ? { ...otherDeltaFields, tool_calls: mergedToolCalls }
              : { tool_calls: mergedToolCalls },
            finish_reason: null,
            logprobs: null,
          });
          mainChoices.push(
            hasPreFinishDelta
              ? { ...choice, delta: {} }
              : toolCallsChanged ? { ...choice, delta: nextDelta } : choice,
          );
          continue;
        }
      }

      if (
        !toolCallsChanged
        || isTerminal
        || choice.logprobs != null
        || deltaHasOtherFields(nextDelta)
        || (Array.isArray(nextDelta.tool_calls) && nextDelta.tool_calls.length > 0)
      ) {
        mainChoices.push(toolCallsChanged ? { ...choice, delta: nextDelta } : choice);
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
      if (flushed.length === 0) continue;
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
