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
import {
  createRandomOpenAIResponsesItemId,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesCustomTool,
  type OpenAIResponsesFunctionCallOutputItem,
  type OpenAIResponsesFunctionTool,
  type OpenAIResponsesFunctionToolCallItemEx,
  type OpenAIResponsesOutputCustomToolCall,
  type OpenAIResponsesOutputFunctionCallEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
  type OpenAIResponsesTool,
  type OpenAIResponsesToolChoice,
} from '@floway-dev/protocols/openai-responses';

// Lowers OpenAI Responses `type: "custom"` declarations, selectors, and
// history onto single-string `{ input: string }` `function` tools, and
// restores native `custom_tool_call` stream events and echoed declarations on
// egress.
// https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/responses/responses.ts

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const scopeKey = (namespace: string | undefined): string =>
  namespace === undefined ? 'flat' : `ns:${namespace}`;

const scopeNameKey = (namespace: string | undefined, name: string): string =>
  JSON.stringify([namespace ?? null, name]);

interface LoweredCustomTool {
  readonly namespace?: string;
  readonly originalName: string;
  readonly wireName: string;
  originalTool?: OpenAIResponsesCustomTool;
}

interface OpenAIResponsesCustomToolLoweringPlan {
  readonly loweredByOriginal: Map<string, LoweredCustomTool>;
  readonly originalByWire: Map<string, LoweredCustomTool>;
  readonly flatFunctionNames: Set<string>;
  readonly undeclaredChoiceNames: Set<string>;
}

export type LowerOpenAIResponsesCustomToolsResult = LowerRequestResult<
  CanonicalOpenAIResponsesPayload,
  {
    readonly createStreamRestorer: () => LoweringStreamRestorer<OpenAIResponsesStreamEventEx>;
    readonly restoreCompaction: (result: OpenAIResponsesCompactionResultEx) => OpenAIResponsesCompactionResultEx;
  }
>;

const toolListsOf = (
  payload: CanonicalOpenAIResponsesPayload,
): Array<{ readonly tools: readonly OpenAIResponsesTool[]; readonly path: string }> => [
  ...(Array.isArray(payload.tools) ? [{ tools: payload.tools, path: 'tools' }] : []),
  ...payload.input.flatMap((item, index) =>
    item.type === 'additional_tools' || item.type === 'tool_search_output'
      ? [{ tools: item.tools, path: `input[${index}].tools` }]
      : []),
];

const hasCustomToolInList = (tools: readonly OpenAIResponsesTool[]): boolean =>
  tools.some(tool =>
    tool.type === 'custom'
    || (tool.type === 'namespace' && tool.tools.some(child => child.type === 'custom')));

const hasCustomToolChoice = (choice: OpenAIResponsesToolChoice | null | undefined): boolean => {
  if (!isRecord(choice)) return false;
  if (choice.type === 'custom') return true;
  if (choice.type === 'allowed_tools' && Array.isArray(choice.tools)) {
    return choice.tools.some(entry => isRecord(entry) && entry.type === 'custom');
  }
  return false;
};

const hasCustomToolSurface = (payload: CanonicalOpenAIResponsesPayload): boolean =>
  toolListsOf(payload).some(({ tools }) => hasCustomToolInList(tools))
  || payload.input.some(item => item.type === 'custom_tool_call' || item.type === 'custom_tool_call_output')
  || hasCustomToolChoice(payload.tool_choice);

const parseCustomToolFormat = (
  format: OpenAIResponsesCustomTool['format'] | null,
  path: string,
): CustomToolFormatSpec | undefined => {
  if (format === undefined || format === null) return undefined;
  if (!isRecord(format)) {
    throw new CustomToolLoweringError(`Invalid type for '${path}': expected an object.`, path);
  }
  if (format.type === 'text') return { type: 'text' };
  if (format.type === 'grammar' && typeof format.syntax === 'string' && typeof format.definition === 'string') {
    return { type: 'grammar', syntax: format.syntax, definition: format.definition };
  }
  throw new CustomToolLoweringError(`Cannot lower an unrecognized custom tool format at '${path}'.`, path);
};

const buildLoweringPlan = (payload: CanonicalOpenAIResponsesPayload): {
  readonly plan: OpenAIResponsesCustomToolLoweringPlan;
  readonly declaredFunctionSelectors: Set<string>;
} => {
  const functionNamesByScope = new Map<string, Set<string>>();
  const takenByScope = new Map<string, Set<string>>();
  const declaredFunctionSelectors = new Set<string>();
  const ensureSet = (map: Map<string, Set<string>>, key: string): Set<string> => {
    let set = map.get(key);
    if (set === undefined) {
      set = new Set();
      map.set(key, set);
    }
    return set;
  };
  const recordFunctionName = (namespace: string | undefined, name: string): void => {
    const scope = scopeKey(namespace);
    ensureSet(functionNamesByScope, scope).add(name);
    ensureSet(takenByScope, scope).add(name);
  };
  const reserveName = (namespace: string | undefined, name: string): void => {
    ensureSet(takenByScope, scopeKey(namespace)).add(name);
  };

  for (const { tools } of toolListsOf(payload)) {
    for (const tool of tools) {
      if (tool.type === 'function') {
        recordFunctionName(undefined, tool.name);
        declaredFunctionSelectors.add(tool.name);
      } else if (tool.type === 'custom') {
        reserveName(undefined, tool.name);
      } else if (tool.type === 'namespace') {
        for (const child of tool.tools) {
          if (child.type === 'function') {
            recordFunctionName(tool.name, child.name);
            declaredFunctionSelectors.add(`${tool.name}.${child.name}`);
            declaredFunctionSelectors.add(`${tool.name}__${child.name}`);
          } else if (child.type === 'custom') {
            reserveName(tool.name, child.name);
          }
        }
      }
    }
  }
  for (const item of payload.input) {
    if (item.type === 'function_call') {
      recordFunctionName(item.namespace ?? undefined, item.name);
    } else if (item.type === 'custom_tool_call') {
      reserveName(item.namespace, item.name);
    }
  }

  const loweredByOriginal = new Map<string, LoweredCustomTool>();
  const originalByWire = new Map<string, LoweredCustomTool>();

  const allocateCustom = (
    namespace: string | undefined,
    name: string,
    declaration?: OpenAIResponsesCustomTool,
  ): LoweredCustomTool => {
    const originalKey = scopeNameKey(namespace, name);
    const existing = loweredByOriginal.get(originalKey);
    if (existing !== undefined) {
      if (declaration !== undefined && existing.originalTool === undefined) {
        existing.originalTool = declaration;
      }
      return existing;
    }
    const scope = scopeKey(namespace);
    const wireName = allocateLoweredCustomToolName(
      name,
      functionNamesByScope.get(scope),
      ensureSet(takenByScope, scope),
    );
    const entry: LoweredCustomTool = {
      ...(namespace === undefined ? {} : { namespace }),
      originalName: name,
      wireName,
      ...(declaration === undefined ? {} : { originalTool: declaration }),
    };
    loweredByOriginal.set(originalKey, entry);
    originalByWire.set(scopeNameKey(namespace, wireName), entry);
    return entry;
  };

  for (const { tools } of toolListsOf(payload)) {
    for (const tool of tools) {
      if (tool.type === 'custom') allocateCustom(undefined, tool.name, tool);
      else if (tool.type === 'namespace') {
        for (const child of tool.tools) {
          if (child.type === 'custom') allocateCustom(tool.name, child.name, child);
        }
      }
    }
  }
  for (const item of payload.input) {
    if (item.type === 'custom_tool_call') allocateCustom(item.namespace, item.name);
  }

  return {
    plan: {
      loweredByOriginal,
      originalByWire,
      flatFunctionNames: functionNamesByScope.get(scopeKey(undefined)) ?? new Set(),
      undeclaredChoiceNames: new Set(),
    },
    declaredFunctionSelectors,
  };
};

const lowerCustomToolDeclaration = (
  tool: OpenAIResponsesCustomTool,
  wireName: string,
  path: string,
): OpenAIResponsesFunctionTool => {
  const { format, ...rest } = tool;
  const parsedFormat = parseCustomToolFormat(format, `${path}.format`);
  return {
    ...rest,
    type: 'function',
    name: wireName,
    parameters: buildCustomToolInputSchema(parsedFormat),
    strict: false,
  };
};

const lowerTools = (
  tools: readonly OpenAIResponsesTool[],
  plan: OpenAIResponsesCustomToolLoweringPlan,
  basePath: string,
): OpenAIResponsesTool[] => tools.map((tool, index) => {
  const path = `${basePath}[${index}]`;
  if (tool.type === 'custom') {
    const entry = plan.loweredByOriginal.get(scopeNameKey(undefined, tool.name))!;
    return lowerCustomToolDeclaration(tool, entry.wireName, path);
  }
  if (tool.type === 'namespace' && tool.tools.some(child => child.type === 'custom')) {
    return {
      ...tool,
      tools: tool.tools.map((child, childIndex) => {
        if (child.type !== 'custom') return child;
        const entry = plan.loweredByOriginal.get(scopeNameKey(tool.name, child.name))!;
        return lowerCustomToolDeclaration(child, entry.wireName, `${path}.tools[${childIndex}]`);
      }),
    };
  }
  return tool;
});

const restoreTools = (
  tools: readonly OpenAIResponsesTool[],
  plan: OpenAIResponsesCustomToolLoweringPlan,
): OpenAIResponsesTool[] => tools.map(tool => {
  if (tool.type === 'function') {
    const entry = plan.originalByWire.get(scopeNameKey(undefined, tool.name));
    return entry?.originalTool ?? tool;
  }
  if (tool.type === 'namespace') {
    let changed = false;
    const restoredChildren = tool.tools.map(child => {
      if (child.type !== 'function') return child;
      const entry = plan.originalByWire.get(scopeNameKey(tool.name, child.name));
      if (entry?.originalTool === undefined) return child;
      changed = true;
      return entry.originalTool;
    });
    return changed ? { ...tool, tools: restoredChildren } : tool;
  }
  return tool;
});

const matchQualifiedSelector = (
  name: string,
  entries: Iterable<LoweredCustomTool>,
  field: 'originalName' | 'wireName',
): { readonly entry: LoweredCustomTool; readonly separator: '.' | '__' }[] => {
  const matches: Array<{ readonly entry: LoweredCustomTool; readonly separator: '.' | '__' }> = [];
  for (const entry of entries) {
    if (entry.namespace === undefined) continue;
    const target = entry[field];
    if (name === `${entry.namespace}.${target}`) matches.push({ entry, separator: '.' });
    else if (name === `${entry.namespace}__${target}`) matches.push({ entry, separator: '__' });
  }
  return matches;
};

const lowerToolChoice = (
  choice: OpenAIResponsesToolChoice | null,
  plan: OpenAIResponsesCustomToolLoweringPlan,
  declaredFunctionSelectors: ReadonlySet<string>,
): OpenAIResponsesToolChoice | null => {
  if (!isRecord(choice)) return choice;
  const lowerSelector = (selector: Record<string, unknown>, path: string): Record<string, unknown> => {
    if (selector.type !== 'custom' || typeof selector.name !== 'string') return selector;
    const flat = plan.loweredByOriginal.get(scopeNameKey(undefined, selector.name));
    if (flat !== undefined) return { ...selector, type: 'function', name: flat.wireName };
    const qualified = matchQualifiedSelector(selector.name, plan.loweredByOriginal.values(), 'originalName');
    if (qualified.length > 1) {
      throw new CustomToolLoweringError(`Cannot lower ambiguous custom tool selector '${selector.name}'.`, path);
    }
    if (qualified.length === 1) {
      const { entry, separator } = qualified[0]!;
      return { ...selector, type: 'function', name: `${entry.namespace!}${separator}${entry.wireName}` };
    }
    if (declaredFunctionSelectors.has(selector.name)) {
      throw new CustomToolLoweringError(
        `Cannot lower undeclared custom tool selector '${selector.name}' because a function tool with the same name is declared.`,
        path,
      );
    }
    plan.undeclaredChoiceNames.add(selector.name);
    return { ...selector, type: 'function', name: selector.name };
  };
  if (choice.type === 'allowed_tools' && Array.isArray(choice.tools)) {
    return {
      ...choice,
      tools: choice.tools.map((entry, index) => isRecord(entry) ? lowerSelector(entry, `tool_choice.tools[${index}]`) : entry),
    } as OpenAIResponsesToolChoice;
  }
  return lowerSelector(choice, 'tool_choice') as OpenAIResponsesToolChoice;
};

const restoreToolChoice = (
  choice: OpenAIResponsesToolChoice | null,
  plan: OpenAIResponsesCustomToolLoweringPlan,
): OpenAIResponsesToolChoice | null => {
  if (!isRecord(choice)) return choice;
  const restoreSelector = (selector: Record<string, unknown>): Record<string, unknown> => {
    if (selector.type !== 'function' || typeof selector.name !== 'string') return selector;
    const flat = plan.originalByWire.get(scopeNameKey(undefined, selector.name));
    if (flat !== undefined) return { ...selector, type: 'custom', name: flat.originalName };
    if (!plan.flatFunctionNames.has(selector.name)) {
      const qualified = matchQualifiedSelector(selector.name, plan.originalByWire.values(), 'wireName');
      if (qualified.length === 1) {
        const { entry, separator } = qualified[0]!;
        return { ...selector, type: 'custom', name: `${entry.namespace!}${separator}${entry.originalName}` };
      }
    }
    if (plan.undeclaredChoiceNames.has(selector.name)) {
      return { ...selector, type: 'custom', name: selector.name };
    }
    return selector;
  };
  if (choice.type === 'allowed_tools' && Array.isArray(choice.tools)) {
    return {
      ...choice,
      tools: choice.tools.map(entry => isRecord(entry) ? restoreSelector(entry) : entry),
    } as OpenAIResponsesToolChoice;
  }
  return restoreSelector(choice) as OpenAIResponsesToolChoice;
};

// Replayed function_call items use the `fc_` prefix while custom_tool_call
// items use `ctc_`. Mapping between the two preserves uniqueness and keeps
// strict upstream/client prefix validators satisfied on both sides.
const toUpstreamFunctionCallId = (id: string): string =>
  id.startsWith('ctc_') ? `fc_${id.slice(4)}` : id;

const toClientCustomToolCallId = (id: string | undefined): string => {
  if (id === undefined || id === '') return createRandomOpenAIResponsesItemId('custom_tool_call');
  if (id.startsWith('fc_')) return `ctc_${id.slice(3)}`;
  if (id.startsWith('ctc_')) return id;
  return `ctc_${id}`;
};

const lowerInputItem = (
  item: CanonicalOpenAIResponsesInputItem,
  index: number,
  plan: OpenAIResponsesCustomToolLoweringPlan,
): CanonicalOpenAIResponsesInputItem => {
  if (item.type === 'additional_tools' || item.type === 'tool_search_output') {
    if (!hasCustomToolInList(item.tools)) return item;
    return { ...item, tools: lowerTools(item.tools, plan, `input[${index}].tools`) };
  }
  if (item.type === 'custom_tool_call') {
    const entry = plan.loweredByOriginal.get(scopeNameKey(item.namespace, item.name))!;
    const { type: _type, input: rawInput, id, name: _name, ...rest } = item;
    const lowered: OpenAIResponsesFunctionToolCallItemEx = {
      ...rest,
      type: 'function_call',
      name: entry.wireName,
      arguments: wrapCustomToolInput(rawInput),
      ...(id === undefined ? {} : { id: toUpstreamFunctionCallId(id) }),
    };
    return lowered;
  }
  if (item.type === 'custom_tool_call_output') {
    const { type: _type, ...rest } = item;
    const lowered: OpenAIResponsesFunctionCallOutputItem = {
      ...rest,
      type: 'function_call_output',
    };
    return lowered;
  }
  return item;
};

const resolveLoweredCall = (
  item: { readonly name: string; readonly namespace?: string | null },
  plan: OpenAIResponsesCustomToolLoweringPlan,
): LoweredCustomTool | undefined => {
  const namespace = typeof item.namespace === 'string' ? item.namespace : undefined;
  const direct = plan.originalByWire.get(scopeNameKey(namespace, item.name));
  if (direct !== undefined) return direct;
  if (namespace === undefined && !plan.flatFunctionNames.has(item.name)) {
    const qualified = matchQualifiedSelector(item.name, plan.originalByWire.values(), 'wireName');
    if (qualified.length === 1) return qualified[0]!.entry;
  }
  return undefined;
};

const toClientCustomToolCall = (
  item: OpenAIResponsesOutputFunctionCallEx,
  clientItemId: string,
  entry: LoweredCustomTool,
  input: string,
): OpenAIResponsesOutputCustomToolCall => {
  const { type: _type, arguments: _arguments, id: _id, name: _name, namespace: _namespace, ...rest } = item;
  return {
    ...rest,
    type: 'custom_tool_call',
    id: clientItemId,
    name: entry.originalName,
    ...(entry.namespace === undefined ? {} : { namespace: entry.namespace }),
    input,
  };
};

interface TrackedCustomCall {
  readonly outputIndex: number;
  readonly upstreamItemId?: string;
  readonly clientItemId: string;
  readonly entry: LoweredCustomTool;
  bufferedArguments: string;
  emittedInputDone: boolean;
  unwrappedInput?: string;
}

const createOpenAIResponsesCustomToolStreamRestorer = (
  plan: OpenAIResponsesCustomToolLoweringPlan,
): LoweringStreamRestorer<OpenAIResponsesStreamEventEx> => {
  const trackedByIndex = new Map<number, TrackedCustomCall>();
  const trackedByUpstreamId = new Map<string, TrackedCustomCall>();
  const clientIdByUpstreamId = new Map<string, string>();
  let hasSequenceNumbers = false;
  let nextSequence = 0;

  const clientItemIdFor = (upstreamId: string | undefined): string => {
    if (upstreamId !== undefined && upstreamId !== '') {
      const cached = clientIdByUpstreamId.get(upstreamId);
      if (cached !== undefined) return cached;
      const mapped = toClientCustomToolCallId(upstreamId);
      clientIdByUpstreamId.set(upstreamId, mapped);
      return mapped;
    }
    return createRandomOpenAIResponsesItemId('custom_tool_call');
  };

  const track = (
    outputIndex: number,
    upstreamItemId: string | undefined,
    entry: LoweredCustomTool,
    initialArguments = '',
  ): TrackedCustomCall => {
    const state: TrackedCustomCall = {
      outputIndex,
      ...(upstreamItemId === undefined ? {} : { upstreamItemId }),
      clientItemId: clientItemIdFor(upstreamItemId),
      entry,
      bufferedArguments: initialArguments,
      emittedInputDone: false,
    };
    trackedByIndex.set(outputIndex, state);
    if (upstreamItemId !== undefined && upstreamItemId !== '') {
      trackedByUpstreamId.set(upstreamItemId, state);
    }
    return state;
  };

  const lookupTracked = (outputIndex: number, itemId: string | undefined): TrackedCustomCall | undefined => {
    if (itemId !== undefined && itemId !== '') {
      const byId = trackedByUpstreamId.get(itemId);
      if (byId !== undefined) return byId;
    }
    const byIndex = trackedByIndex.get(outputIndex);
    if (byIndex !== undefined && (itemId === undefined || itemId === '' || byIndex.upstreamItemId === undefined || byIndex.upstreamItemId === itemId)) {
      return byIndex;
    }
    return undefined;
  };

  const stampSequence = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => {
    if (!hasSequenceNumbers) return event;
    return { ...event, sequence_number: nextSequence++ };
  };

  const restoreOutputItem = (item: OpenAIResponsesOutputItemEx, outputIndex: number): OpenAIResponsesOutputItemEx => {
    if (item.type === 'additional_tools' || item.type === 'tool_search_output') {
      const restored = restoreTools(item.tools, plan);
      return restored.some((tool, index) => tool !== item.tools[index]) ? { ...item, tools: restored } : item;
    }
    if (item.type !== 'function_call') return item;
    const tracked = lookupTracked(outputIndex, item.id);
    if (tracked !== undefined) {
      const input = tracked.unwrappedInput ?? unwrapCustomToolInput(item.arguments !== '' ? item.arguments : tracked.bufferedArguments);
      return toClientCustomToolCall(item, tracked.clientItemId, tracked.entry, input);
    }
    const match = resolveLoweredCall(item, plan);
    if (match === undefined) return item;
    return toClientCustomToolCall(item, clientItemIdFor(item.id), match, unwrapCustomToolInput(item.arguments));
  };

  const restoreResponse = (response: OpenAIResponsesResultEx): OpenAIResponsesResultEx => {
    const record = response as OpenAIResponsesResultEx & { tools?: OpenAIResponsesTool[] | null };
    return {
      ...response,
      output: response.output.map((item, index) => restoreOutputItem(item, index)),
      ...(Object.hasOwn(record, 'tools')
        ? { tools: record.tools == null ? record.tools : restoreTools(record.tools, plan) }
        : {}),
      ...(response.tool_choice !== undefined
        ? { tool_choice: restoreToolChoice(response.tool_choice, plan) }
        : {}),
    } as OpenAIResponsesResultEx;
  };

  const push = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx[] => {
    if (typeof event.sequence_number === 'number') hasSequenceNumbers = true;

    if (event.type === 'response.output_item.added') {
      if (event.item.type === 'function_call') {
        const match = resolveLoweredCall(event.item, plan);
        if (match !== undefined) {
          const state = track(event.output_index, event.item.id, match, event.item.arguments ?? '');
          return [stampSequence({
            ...event,
            item: toClientCustomToolCall(event.item, state.clientItemId, match, ''),
          })];
        }
      } else if (event.item.type === 'additional_tools' || event.item.type === 'tool_search_output') {
        return [stampSequence({ ...event, item: restoreOutputItem(event.item, event.output_index) })];
      }
      return [stampSequence(event)];
    }

    if (event.type === 'response.function_call_arguments.delta') {
      const tracked = lookupTracked(event.output_index, event.item_id);
      if (tracked !== undefined) {
        tracked.bufferedArguments += event.delta;
        return [];
      }
      return [stampSequence(event)];
    }

    if (event.type === 'response.function_call_arguments.done') {
      let tracked = lookupTracked(event.output_index, event.item_id);
      if (tracked === undefined && typeof event.name === 'string') {
        const match = resolveLoweredCall({ name: event.name }, plan);
        if (match !== undefined) tracked = track(event.output_index, event.item_id, match);
      }
      if (tracked !== undefined) {
        const wrapped = event.arguments !== '' ? event.arguments : tracked.bufferedArguments;
        const unwrapped = unwrapCustomToolInput(wrapped);
        tracked.unwrappedInput = unwrapped;
        tracked.emittedInputDone = true;
        const emitted: OpenAIResponsesStreamEventEx[] = [];
        if (unwrapped !== '') {
          emitted.push(stampSequence({
            type: 'response.custom_tool_call_input.delta',
            item_id: tracked.clientItemId,
            output_index: event.output_index,
            delta: unwrapped,
          }));
        }
        emitted.push(stampSequence({
          type: 'response.custom_tool_call_input.done',
          item_id: tracked.clientItemId,
          output_index: event.output_index,
          input: unwrapped,
        }));
        return emitted;
      }
      return [stampSequence(event)];
    }

    if (event.type === 'response.output_item.done') {
      if (event.item.type === 'function_call') {
        const tracked = lookupTracked(event.output_index, event.item.id);
        if (tracked !== undefined) {
          const wrapped = event.item.arguments !== '' ? event.item.arguments : tracked.bufferedArguments;
          const unwrapped = tracked.emittedInputDone ? tracked.unwrappedInput! : unwrapCustomToolInput(wrapped);
          tracked.unwrappedInput = unwrapped;
          const emitted: OpenAIResponsesStreamEventEx[] = [];
          if (!tracked.emittedInputDone && tracked.bufferedArguments !== '') {
            tracked.emittedInputDone = true;
            if (unwrapped !== '') {
              emitted.push(stampSequence({
                type: 'response.custom_tool_call_input.delta',
                item_id: tracked.clientItemId,
                output_index: event.output_index,
                delta: unwrapped,
              }));
            }
            emitted.push(stampSequence({
              type: 'response.custom_tool_call_input.done',
              item_id: tracked.clientItemId,
              output_index: event.output_index,
              input: unwrapped,
            }));
          }
          emitted.push(stampSequence({
            ...event,
            item: toClientCustomToolCall(event.item, tracked.clientItemId, tracked.entry, unwrapped),
          }));
          return emitted;
        }
        const match = resolveLoweredCall(event.item, plan);
        if (match !== undefined) {
          const state = track(event.output_index, event.item.id, match);
          const unwrapped = unwrapCustomToolInput(event.item.arguments);
          state.unwrappedInput = unwrapped;
          return [stampSequence({
            ...event,
            item: toClientCustomToolCall(event.item, state.clientItemId, match, unwrapped),
          })];
        }
      } else if (event.item.type === 'additional_tools' || event.item.type === 'tool_search_output') {
        return [stampSequence({ ...event, item: restoreOutputItem(event.item, event.output_index) })];
      }
      return [stampSequence(event)];
    }

    if (event.type === 'response.output_item.interrupted') {
      const tracked = lookupTracked(event.output_index, event.item_id);
      if (tracked !== undefined) {
        return [stampSequence({ ...event, item_id: tracked.clientItemId })];
      }
      return [stampSequence(event)];
    }

    if (event.type === 'response.queued' || event.type === 'response.created' || event.type === 'response.in_progress'
      || event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
      return [stampSequence({ ...event, response: restoreResponse(event.response) })];
    }

    return [stampSequence(event)];
  };

  return { push, flush: () => [] };
};

const bindResponsesCustomToolRestorers = (plan: OpenAIResponsesCustomToolLoweringPlan) => ({
  createStreamRestorer: (): LoweringStreamRestorer<OpenAIResponsesStreamEventEx> =>
    createOpenAIResponsesCustomToolStreamRestorer(plan),
  restoreCompaction: (result: OpenAIResponsesCompactionResultEx): OpenAIResponsesCompactionResultEx =>
    restoreOpenAIResponsesCustomToolCompactionOutput(result, plan),
});

export const lowerOpenAIResponsesCustomTools = (
  payload: CanonicalOpenAIResponsesPayload,
): LowerOpenAIResponsesCustomToolsResult => {
  if (!hasCustomToolSurface(payload)) {
    return { kind: 'unchanged' };
  }

  const { plan, declaredFunctionSelectors } = buildLoweringPlan(payload);
  try {
    const { tools, tool_choice: toolChoice } = payload;
    const rewrittenPayload: CanonicalOpenAIResponsesPayload = {
      ...payload,
      ...(Array.isArray(tools) ? { tools: lowerTools(tools, plan, 'tools') } : {}),
      ...(toolChoice === undefined ? {} : { tool_choice: lowerToolChoice(toolChoice, plan, declaredFunctionSelectors) }),
      input: payload.input.map((item, index) => lowerInputItem(item, index, plan)),
    };
    return {
      kind: 'rewritten',
      payload: rewrittenPayload,
      ...bindResponsesCustomToolRestorers(plan),
    };
  } catch (error) {
    if (error instanceof CustomToolLoweringError) {
      return { kind: 'error', message: error.message, param: error.param };
    }
    throw error;
  }
};

const restoreOpenAIResponsesCustomToolCompactionOutput = (
  result: OpenAIResponsesCompactionResultEx,
  plan: OpenAIResponsesCustomToolLoweringPlan,
): OpenAIResponsesCompactionResultEx => {
  if (!Array.isArray(result.output)) return result;
  let changed = false;
  const output = result.output.map(item => {
    const candidate = item as OpenAIResponsesOutputItemEx;
    if (candidate.type === 'additional_tools' || candidate.type === 'tool_search_output') {
      const restored = restoreTools(candidate.tools, plan);
      if (restored.some((tool, index) => tool !== candidate.tools[index])) {
        changed = true;
        return { ...candidate, tools: restored };
      }
      return item;
    }
    if (candidate.type !== 'function_call') return item;
    const match = resolveLoweredCall(candidate, plan);
    if (match === undefined) return item;
    changed = true;
    return toClientCustomToolCall(
      candidate,
      toClientCustomToolCallId(candidate.id),
      match,
      unwrapCustomToolInput(candidate.arguments),
    );
  });
  return changed ? { ...result, output } : result;
};
