import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesCustomToolCallItem,
  OpenAIResponsesFunctionToolCallItemEx,
  OpenAIResponsesOutputFunctionCallEx,
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStoredItem,
  OpenAIResponsesStreamEventEx,
  OpenAIResponsesTool,
  OpenAIResponsesToolChoice,
} from '@floway-dev/protocols/openai-responses';

const CLIENT_NAMESPACE = 'collaboration';
// Shared ordinary namespace spelling used by deployed Codex gateways.
// https://github.com/lidge-jun/opencodex/blob/e45692f8d8e4dedfb4e9b0217fc245080fb2fba8/src/responses/plaintext-v2-agent-messages.ts#L1-L6
const UPSTREAM_NAMESPACE = 'collaboration-optimize';
// Codex dispatches these message actions locally when the marker is empty.
// https://github.com/openai/codex/blob/c4f42d161ae44a8d696ee9fb595709661979d187/codex-rs/core/src/tools/router.rs#L31-L55
const MESSAGE_ACTIONS = new Set(['spawn_agent', 'send_message', 'followup_task']);

const toolInventories = (
  payload: CanonicalOpenAIResponsesPayload,
): Array<readonly OpenAIResponsesTool[] | null | undefined> => [
  payload.tools,
  ...payload.input.flatMap(item =>
    item.type === 'additional_tools' || item.type === 'tool_search_output' ? [item.tools] : []),
];

export const hasCollaborationNamespace = (payload: CanonicalOpenAIResponsesPayload): boolean =>
  toolInventories(payload).some(tools =>
    (tools ?? []).some(tool => tool.type === 'namespace' && tool.name === CLIENT_NAMESPACE))
  || payload.input.some(
    item => (item.type === 'function_call' || item.type === 'custom_tool_call') && item.namespace === CLIENT_NAMESPACE,
  );

const namespaceNames = (payload: CanonicalOpenAIResponsesPayload): Set<string> => {
  const names = new Set<string>();
  const reserve = (value: object): void => {
    const name = 'name' in value ? value.name : undefined;
    const namespace = 'namespace' in value ? value.namespace : undefined;
    if (typeof namespace === 'string') names.add(namespace);
    if (typeof name === 'string') {
      names.add(name);
      const firstSegment = name.split(/[.]|__/)[0];
      if (firstSegment !== undefined) names.add(firstSegment);
    }
  };
  for (const tools of toolInventories(payload)) {
    for (const tool of tools ?? []) {
      reserve(tool);
      if (tool.type === 'namespace') {
        for (const child of tool.tools) reserve(child);
      }
    }
  }
  for (const item of payload.input) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') reserve(item);
  }
  const choice = payload.tool_choice;
  if (typeof choice === 'object' && choice !== null) {
    reserve(choice);
    if (choice.type === 'allowed_tools') {
      for (const tool of choice.tools) reserve(tool);
    }
  }
  return names;
};

const upstreamNamespace = (occupied: ReadonlySet<string>): string => {
  for (let suffix = 1; suffix <= 1000; suffix += 1) {
    const candidate = suffix === 1 ? UPSTREAM_NAMESPACE : `${UPSTREAM_NAMESPACE}-${suffix}`;
    if (!occupied.has(candidate)) return candidate;
  }
  throw new Error('Unable to resolve a free collaboration namespace within 1000 attempts');
};

const stripMessageEncryption = <T extends OpenAIResponsesTool>(tool: T): T => {
  if (tool.type !== 'function' || !MESSAGE_ACTIONS.has(tool.name) || !isJsonObject(tool.parameters)) return tool;
  const properties = tool.parameters.properties;
  if (!isJsonObject(properties) || !isJsonObject(properties.message)) return tool;
  const message = { ...properties.message };
  delete message.encrypted;
  return {
    ...tool,
    parameters: {
      ...tool.parameters,
      properties: { ...properties, message },
    },
  };
};

const rewriteTools = (
  tools: readonly OpenAIResponsesTool[],
  fromNamespace: string,
  toNamespace: string,
): OpenAIResponsesTool[] =>
  tools.map(tool => {
    if (tool.type !== 'namespace' || tool.name !== fromNamespace) return tool;
    return {
      ...tool,
      name: toNamespace,
      ...(fromNamespace === CLIENT_NAMESPACE ? { tools: tool.tools.map(stripMessageEncryption) } : {}),
    };
  });

const rewriteIdentity = <T extends { namespace?: unknown; name?: unknown }>(
  value: T,
  from: string,
  to: string,
  names: ReadonlySet<string>,
  flatNames: ReadonlySet<string>,
): T => {
  if (value.namespace != null && value.namespace !== from) return value;
  if (value.namespace === from && typeof value.name === 'string' && names.has(value.name)) {
    return { ...value, namespace: to };
  }
  if (typeof value.name !== 'string' || (value.namespace == null && flatNames.has(value.name))) return value;
  for (const separator of ['.', '__']) {
    const prefix = `${from}${separator}`;
    if (value.name.startsWith(prefix) && names.has(value.name.slice(prefix.length))) {
      return { ...value, namespace: to, name: value.name.slice(prefix.length) };
    }
  }
  return value.namespace === from ? { ...value, namespace: to } : value;
};

const rewriteSelector = (
  value: Record<string, unknown>,
  fromNamespace: string,
  toNamespace: string,
  names: ReadonlySet<string>,
  flatNames: ReadonlySet<string>,
): Record<string, unknown> => {
  if (value.type === 'namespace' && value.name === fromNamespace) return { ...value, name: toNamespace };
  if (value.type !== 'function' && value.type !== 'custom') return value;
  if ('namespace' in value) return value;
  const identity = rewriteIdentity(value, fromNamespace, toNamespace, names, flatNames);
  if (identity !== value && value.namespace === undefined && typeof value.name === 'string') {
    const separator = value.name.startsWith(`${fromNamespace}__`) ? '__' : '.';
    const { namespace: _namespace, ...rest } = identity;
    return { ...rest, name: `${toNamespace}${separator}${String(identity.name)}` };
  }
  return identity;
};

const rewriteToolChoice = (
  toolChoice: OpenAIResponsesToolChoice | null,
  fromNamespace: string,
  toNamespace: string,
  names: ReadonlySet<string>,
  flatNames: ReadonlySet<string>,
): OpenAIResponsesToolChoice | null => {
  if (!isJsonObject(toolChoice)) return toolChoice;
  const rewritten = rewriteSelector(toolChoice, fromNamespace, toNamespace, names, flatNames);
  if (Array.isArray(rewritten.tools)) {
    return {
      ...rewritten,
      tools: rewritten.tools.map(tool =>
        isJsonObject(tool) ? rewriteSelector(tool, fromNamespace, toNamespace, names, flatNames) : tool),
    } as OpenAIResponsesToolChoice;
  }
  return rewritten as OpenAIResponsesToolChoice;
};

const requestItem = (
  item: CanonicalOpenAIResponsesInputItem,
  targetNamespace: string,
  names: ReadonlySet<string>,
  flatNames: ReadonlySet<string>,
): CanonicalOpenAIResponsesInputItem => {
  if (item.type === 'additional_tools' || item.type === 'tool_search_output') {
    return {
      ...item,
      tools: rewriteTools(item.tools, CLIENT_NAMESPACE, targetNamespace),
    };
  }
  if (item.type !== 'function_call' && item.type !== 'custom_tool_call') return item;
  const projected = rewriteIdentity(item, CLIENT_NAMESPACE, targetNamespace, names, flatNames);
  if (projected === item) return item;
  if (projected.type === 'custom_tool_call') return projected;
  if (!MESSAGE_ACTIONS.has(projected.name)) return projected;
  // https://github.com/openai/codex/blob/c4f42d161ae44a8d696ee9fb595709661979d187/codex-rs/core/src/client.rs#L848-L860
  if (
    projected.encrypted_function_args !== undefined
    && (!Array.isArray(projected.encrypted_function_args) || projected.encrypted_function_args.length > 0)
  ) {
    throw new TypeError(`Cannot project encrypted collaboration history '${projected.name}' onto a plaintext upstream`);
  }
  const { encrypted_function_args: _plaintextMarker, ...rest } = projected;
  return { ...rest, namespace: targetNamespace };
};

const restoreFunctionOrCustomItem = <
  Item extends OpenAIResponsesOutputFunctionCallEx | OpenAIResponsesFunctionToolCallItemEx | OpenAIResponsesCustomToolCallItem,
>(
  item: Item,
  targetNamespace: string,
  names: ReadonlySet<string>,
): Item => {
  const projected = rewriteIdentity(item, targetNamespace, CLIENT_NAMESPACE, names, new Set());
  if (projected === item) return item;
  if (projected.type === 'custom_tool_call') return projected;
  if (
    MESSAGE_ACTIONS.has(projected.name)
    && projected.encrypted_function_args !== undefined
    && (!Array.isArray(projected.encrypted_function_args) || projected.encrypted_function_args.length > 0)
  ) {
    throw new TypeError(`Plaintext collaboration upstream returned encrypted arguments for '${projected.name}'`);
  }
  return {
    ...projected,
    namespace: CLIENT_NAMESPACE,
    ...(MESSAGE_ACTIONS.has(projected.name) ? { encrypted_function_args: [] } : {}),
  };
};

const restoreClientOutputItem = (
  item: OpenAIResponsesOutputItemEx,
  targetNamespace: string,
  names: ReadonlySet<string>,
): OpenAIResponsesOutputItemEx => {
  if (item.type === 'additional_tools' || item.type === 'tool_search_output') {
    return {
      ...item,
      tools: rewriteTools(item.tools, targetNamespace, CLIENT_NAMESPACE),
    };
  }
  if (item.type === 'function_call' || item.type === 'custom_tool_call') {
    return restoreFunctionOrCustomItem(item, targetNamespace, names);
  }
  return item;
};

const restoreClientStoredItem = (
  item: OpenAIResponsesStoredItem,
  targetNamespace: string,
  names: ReadonlySet<string>,
): OpenAIResponsesStoredItem => {
  if (item.type === 'additional_tools' || item.type === 'tool_search_output') {
    return {
      ...item,
      tools: rewriteTools(item.tools, targetNamespace, CLIENT_NAMESPACE),
    };
  }
  if (item.type === 'function_call' || item.type === 'custom_tool_call') {
    return restoreFunctionOrCustomItem(item, targetNamespace, names);
  }
  return item;
};

const clientResponse = (
  response: OpenAIResponsesResultEx,
  targetNamespace: string,
  names: ReadonlySet<string>,
): OpenAIResponsesResultEx => ({
  ...response,
  output: response.output.map(item => restoreClientOutputItem(item, targetNamespace, names)),
  ...(Array.isArray(response.tools)
    ? { tools: rewriteTools(response.tools, targetNamespace, CLIENT_NAMESPACE) }
    : {}),
  ...(response.tool_choice !== undefined
    ? { tool_choice: rewriteToolChoice(response.tool_choice, targetNamespace, CLIENT_NAMESPACE, names, new Set()) }
    : {}),
});

interface CallIdentityCarrier {
  readonly type: string;
  readonly id?: unknown;
  readonly item_id?: unknown;
  readonly call_id?: unknown;
  readonly name?: unknown;
  readonly namespace?: unknown;
  readonly encrypted_function_args?: unknown;
}

// Sparse events identify a call through any of its coordinates; binding all
// coordinates prevents later snapshots from changing the dispatch identity.
// https://github.com/lidge-jun/opencodex/blob/e45692f8d8e4dedfb4e9b0217fc245080fb2fba8/src/responses/plaintext-v2-agent-messages.ts#L827-L902
const createClientEventRestorer = (targetNamespace: string, names: ReadonlySet<string>) => {
  type Binding = { name?: string; namespace?: string; encrypted: boolean; keys: Set<string> };
  const bindings = new Map<string, Binding>();
  const IDENTITY_TYPES = new Set(['function_call', 'response.function_call_arguments.done']);

  const bindCarrier = <T extends CallIdentityCarrier>(
    raw: T,
    outputIndex?: number,
  ): { readonly value: T; readonly binding: Binding } => {
    const value = rewriteIdentity(raw, targetNamespace, targetNamespace, names, new Set());
    const keys = [
      typeof value.id === 'string' ? `id:${value.id}` : undefined,
      typeof value.item_id === 'string' ? `id:${value.item_id}` : undefined,
      typeof value.call_id === 'string' ? `call:${value.call_id}` : undefined,
      outputIndex === undefined ? undefined : `index:${outputIndex}`,
    ].filter((key): key is string => key !== undefined);
    const groups = [...new Set(keys.flatMap(key => {
      const prior = bindings.get(key);
      return prior === undefined ? [] : [prior];
    }))];
    const marker = value.encrypted_function_args;
    const binding: Binding = {
      keys: new Set(keys),
      encrypted:
        (marker !== undefined && (!Array.isArray(marker) || marker.length > 0))
        || groups.some(group => group.encrypted),
    };
    const isIdentityCarrier = IDENTITY_TYPES.has(value.type);

    const normalize = (identity: { namespace?: unknown; name?: unknown }): { namespace?: unknown; name?: unknown } => {
      const name = identity.name;
      if (typeof name !== 'string') return identity;
      if (identity.namespace !== undefined && identity.namespace !== null) return identity;
      for (const separator of ['__', '.']) {
        const at = name.lastIndexOf(separator);
        if (at > 0) return { namespace: name.slice(0, at), name: name.slice(at + separator.length) };
      }
      return identity;
    };

    for (const identity of [...groups, ...(isIdentityCarrier ? [value] : [])]) {
      const candidate = normalize(identity);
      for (const field of ['namespace', 'name'] as const) {
        const next = candidate[field];
        if (next === undefined) continue;
        if (typeof next !== 'string' || (binding[field] !== undefined && binding[field] !== next)) {
          throw new TypeError('Conflicting collaboration stream call identity');
        }
        binding[field] = next;
      }
    }
    for (const group of groups) {
      for (const key of group.keys) binding.keys.add(key);
    }
    for (const key of binding.keys) bindings.set(key, binding);

    if (binding.namespace !== targetNamespace) return { value, binding };
    if (binding.name !== undefined && MESSAGE_ACTIONS.has(binding.name) && binding.encrypted) {
      throw new TypeError(`Plaintext collaboration upstream returned encrypted arguments for '${binding.name}'`);
    }
    return { value, binding };
  };

  const bindFunctionCallItem = <
    Item extends OpenAIResponsesOutputFunctionCallEx | OpenAIResponsesFunctionToolCallItemEx,
  >(
    item: Item,
    outputIndex: number,
  ): Item => {
    const { value, binding } = bindCarrier(item, outputIndex);
    if (binding.namespace !== targetNamespace) return value;
    return {
      ...value,
      namespace: targetNamespace,
      ...(binding.name !== undefined ? { name: binding.name } : {}),
    };
  };

  const restoreEvent = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => {
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      const item: OpenAIResponsesOutputItemEx = event.item.type === 'function_call'
        ? bindFunctionCallItem(event.item, event.output_index)
        : event.item;
      return { ...event, item: restoreClientOutputItem(item, targetNamespace, names) };
    }
    if (event.type === 'response.function_call_arguments.delta' || event.type === 'response.function_call_arguments.done') {
      const { value: bound } = bindCarrier(event, event.output_index);
      const identity = bindings.get(`id:${event.item_id}`) ?? bindings.get(`index:${event.output_index}`);
      if (identity?.namespace !== targetNamespace) return event;
      const hasNamespace = 'namespace' in bound && bound.namespace !== undefined;
      return {
        ...bound,
        ...(hasNamespace ? { namespace: CLIENT_NAMESPACE } : {}),
        ...(event.type === 'response.function_call_arguments.done'
          && identity.name !== undefined
          && MESSAGE_ACTIONS.has(identity.name)
          ? { encrypted_function_args: [] }
          : {}),
      };
    }
    if (
      event.type === 'response.queued'
      || event.type === 'response.created'
      || event.type === 'response.in_progress'
      || event.type === 'response.completed'
      || event.type === 'response.incomplete'
      || event.type === 'response.failed'
    ) {
      const response: OpenAIResponsesResultEx = {
        ...event.response,
        output: event.response.output.map((item, index): OpenAIResponsesOutputItemEx =>
          item.type === 'function_call' ? bindFunctionCallItem(item, index) : item),
      };
      return { ...event, response: clientResponse(response, targetNamespace, names) };
    }
    return event;
  };

  const restoreCompactionResult = (
    result: OpenAIResponsesCompactionResultEx,
  ): OpenAIResponsesCompactionResultEx => ({
    ...result,
    output: result.output.map((item, index): OpenAIResponsesStoredItem => {
      if (item.type === 'function_call') {
        return restoreClientStoredItem(bindFunctionCallItem(item, index), targetNamespace, names);
      }
      return restoreClientStoredItem(item, targetNamespace, names);
    }),
  });

  return { restoreEvent, restoreCompactionResult };
};

// Rewrites the reserved `collaboration` namespace to an ordinary per-request
// namespace so plaintext upstreams accept it, then restores the reserved
// identity and empty `encrypted_function_args` marker on egress.
// https://github.com/openai/codex/blob/c4f42d161ae44a8d696ee9fb595709661979d187/codex-rs/core/src/tools/router.rs#L31-L55
// https://github.com/openai/codex/blob/c4f42d161ae44a8d696ee9fb595709661979d187/codex-rs/core/tests/suite/subagent_notifications.rs#L1514-L1563
export const projectOpenAIResponsesCollaboration = (payload: CanonicalOpenAIResponsesPayload) => {
  if (!hasCollaborationNamespace(payload)) return undefined;
  const names = new Set<string>();
  const flatNames = new Set<string>();
  for (const tools of toolInventories(payload)) {
    for (const tool of tools ?? []) {
      if (tool.type === 'namespace' && tool.name === CLIENT_NAMESPACE) {
        for (const child of tool.tools) names.add(child.name);
      } else if (tool.type === 'function' || tool.type === 'custom') {
        flatNames.add(tool.name);
      }
    }
  }
  for (const item of payload.input) {
    if ((item.type === 'function_call' || item.type === 'custom_tool_call') && item.namespace === CLIENT_NAMESPACE) {
      names.add(item.name);
    }
  }
  const targetNamespace = upstreamNamespace(namespaceNames(payload));
  const { tools, tool_choice: toolChoice } = payload;
  const restorer = createClientEventRestorer(targetNamespace, names);
  return {
    payload: {
      ...payload,
      ...(tools == null ? {} : { tools: rewriteTools(tools, CLIENT_NAMESPACE, targetNamespace) }),
      ...(toolChoice === undefined
        ? {}
        : { tool_choice: rewriteToolChoice(toolChoice, CLIENT_NAMESPACE, targetNamespace, names, flatNames) }),
      input: payload.input.map(item => requestItem(item, targetNamespace, names, flatNames)),
    },
    restoreEvent: restorer.restoreEvent,
    restoreCompactionResult: restorer.restoreCompactionResult,
  };
};
