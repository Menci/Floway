import { openaiResponsesBodySpace, openaiResponsesInputProtocolError } from '../space.ts';
import { ok, required, transformStream, type Result } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
  OpenAIResponsesTool,
  OpenAIResponsesToolChoice,
} from '@floway-dev/protocols/openai-responses';
import {
  hasFlag,
  streamOutcome,
  type ProtocolError,
  type UpstreamModel,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const CLIENT_NAMESPACE = 'collaboration';
// Shared ordinary namespace spelling used by deployed Codex gateways.
// https://github.com/lidge-jun/opencodex/blob/e45692f8d8e4dedfb4e9b0217fc245080fb2fba8/src/responses/plaintext-v2-agent-messages.ts#L1-L6
const UPSTREAM_NAMESPACE = 'collaboration-optimize';
// Codex dispatches these message actions locally when the marker is empty.
// https://github.com/openai/codex/blob/c4f42d161ae44a8d696ee9fb595709661979d187/codex-rs/core/src/tools/router.rs#L31-L55
const MESSAGE_ACTIONS = new Set(['spawn_agent', 'send_message', 'followup_task']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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
  || payload.input.some(item =>
    (item.type === 'function_call' || item.type === 'custom_tool_call') && item.namespace === CLIENT_NAMESPACE);

const namespaceNames = (payload: CanonicalOpenAIResponsesPayload): Set<string> => {
  const names = new Set<string>();
  const reserve = (value: object): void => {
    const { name, namespace } = value as { name?: unknown; namespace?: unknown };
    if (typeof namespace === 'string') names.add(namespace);
    if (typeof name === 'string') {
      names.add(name);
      const prefix = name.split(/[.]|__/)[0];
      if (prefix !== undefined) names.add(prefix);
    }
  };
  for (const tools of toolInventories(payload)) {
    for (const tool of tools ?? []) {
      reserve(tool);
      if (tool.type === 'namespace') for (const child of tool.tools) reserve(child);
    }
  }
  for (const item of payload.input) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') reserve(item);
  }
  const choice = payload.tool_choice;
  if (typeof choice === 'object' && choice !== null) {
    reserve(choice);
    if (choice.type === 'allowed_tools') for (const tool of choice.tools) reserve(tool);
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
  if (tool.type !== 'function' || !MESSAGE_ACTIONS.has(tool.name) || !isRecord(tool.parameters)) return tool;
  const properties = tool.parameters.properties;
  if (!isRecord(properties) || !isRecord(properties.message)) return tool;
  const { encrypted: _encrypted, ...message } = properties.message;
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
): OpenAIResponsesTool[] => tools.map(tool => {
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

const rewriteToolChoice = (
  toolChoice: OpenAIResponsesToolChoice | null,
  fromNamespace: string,
  toNamespace: string,
  names: ReadonlySet<string>,
  flatNames: ReadonlySet<string>,
): OpenAIResponsesToolChoice | null => {
  if (!isRecord(toolChoice)) return toolChoice;
  const rewrite = (value: Record<string, unknown>): Record<string, unknown> => {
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
  const rewritten = rewrite(toolChoice);
  return (Array.isArray(rewritten.tools)
    ? { ...rewritten, tools: rewritten.tools.map(tool => (isRecord(tool) ? rewrite(tool) : tool)) }
    : rewritten) as OpenAIResponsesToolChoice;
};

type ProjectRequestItemResult =
  | { readonly ok: true; readonly item: CanonicalOpenAIResponsesInputItem }
  | { readonly ok: false; readonly message: string };

const projectRequestItem = (
  item: CanonicalOpenAIResponsesInputItem,
  targetNamespace: string,
  names: ReadonlySet<string>,
  flatNames: ReadonlySet<string>,
): ProjectRequestItemResult => {
  if (item.type === 'additional_tools' || item.type === 'tool_search_output') {
    return {
      ok: true,
      item: {
        ...item,
        tools: rewriteTools(item.tools, CLIENT_NAMESPACE, targetNamespace),
      },
    };
  }
  if (item.type !== 'function_call' && item.type !== 'custom_tool_call') return { ok: true, item };
  const projected = rewriteIdentity(item, CLIENT_NAMESPACE, targetNamespace, names, flatNames);
  if (projected === item) return { ok: true, item };
  if (projected.type === 'custom_tool_call') return { ok: true, item: projected };
  if (!MESSAGE_ACTIONS.has(projected.name)) return { ok: true, item: projected };
  // Codex removes this marker from replay for providers not named exactly
  // `OpenAI`, including Floway. Absence remains the plaintext replay form;
  // explicit null/non-empty values prove encrypted mode and reject fail-closed.
  // https://github.com/openai/codex/blob/c4f42d161ae44a8d696ee9fb595709661979d187/codex-rs/core/src/client.rs#L848-L860
  if (
    projected.encrypted_function_args !== undefined
    && (!Array.isArray(projected.encrypted_function_args) || projected.encrypted_function_args.length > 0)
  ) {
    return {
      ok: false,
      message: `Cannot project encrypted collaboration history '${projected.name}' onto a plaintext upstream`,
    };
  }
  const { encrypted_function_args: _plaintextMarker, ...rest } = projected;
  return { ok: true, item: { ...rest, namespace: targetNamespace } };
};

const clientItem = (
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
  if (item.type !== 'function_call' && item.type !== 'custom_tool_call') return item;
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

const clientResponse = (
  response: OpenAIResponsesResultEx,
  targetNamespace: string,
  names: ReadonlySet<string>,
): OpenAIResponsesResultEx => {
  const record = response as OpenAIResponsesResultEx & { tools?: OpenAIResponsesTool[] | null };
  return {
    ...response,
    output: response.output.map(item => clientItem(item, targetNamespace, names)),
    ...(Object.hasOwn(record, 'tools')
      ? { tools: record.tools == null ? record.tools : rewriteTools(record.tools, targetNamespace, CLIENT_NAMESPACE) }
      : {}),
    ...(response.tool_choice !== undefined
      ? { tool_choice: rewriteToolChoice(response.tool_choice, targetNamespace, CLIENT_NAMESPACE, names, new Set()) }
      : {}),
  } as OpenAIResponsesResultEx;
};

// https://github.com/lidge-jun/opencodex/blob/e45692f8d8e4dedfb4e9b0217fc245080fb2fba8/src/responses/plaintext-v2-agent-messages.ts#L827-L902
const createClientEventRestorer = (targetNamespace: string, names: ReadonlySet<string>) => {
  type Binding = { name?: string; namespace?: string; encrypted: boolean; keys: Set<string> };
  const bindings = new Map<string, Binding>();
  const IDENTITY_TYPES = new Set(['function_call', 'response.function_call_arguments.done']);

  const normalize = (identity: Record<string, unknown>): { namespace?: unknown; name?: unknown } => {
    const name = identity.name;
    if (typeof name !== 'string') return identity;
    if (identity.namespace !== undefined && identity.namespace !== null) return identity;
    for (const separator of ['__', '.']) {
      const at = name.lastIndexOf(separator);
      if (at > 0) return { namespace: name.slice(0, at), name: name.slice(at + separator.length) };
    }
    return identity;
  };

  const bind = (value: Record<string, unknown>, outputIndex?: number): Record<string, unknown> => {
    const rewritten = rewriteIdentity(value, targetNamespace, targetNamespace, names, new Set());
    const keys = [
      typeof rewritten.id === 'string' ? `id:${rewritten.id}` : undefined,
      typeof rewritten.item_id === 'string' ? `id:${rewritten.item_id}` : undefined,
      typeof rewritten.call_id === 'string' ? `call:${rewritten.call_id}` : undefined,
      outputIndex === undefined ? undefined : `index:${outputIndex}`,
    ].filter((key): key is string => key !== undefined);
    const groups = [...new Set(keys.flatMap(key => {
      const prior = bindings.get(key);
      return prior === undefined ? [] : [prior];
    }))];
    const marker = rewritten.encrypted_function_args;
    const binding: Binding = {
      keys: new Set(keys),
      encrypted: (marker !== undefined && (!Array.isArray(marker) || marker.length > 0))
        || groups.some(group => group.encrypted),
    };
    const isIdentityCarrier = typeof rewritten.type === 'string' && IDENTITY_TYPES.has(rewritten.type);
    for (const identity of [...groups, ...(isIdentityCarrier ? [rewritten] : [])]) {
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
    for (const group of groups) for (const key of group.keys) binding.keys.add(key);
    for (const key of binding.keys) bindings.set(key, binding);
    if (binding.namespace !== targetNamespace) return rewritten;
    if (binding.name !== undefined && MESSAGE_ACTIONS.has(binding.name) && binding.encrypted) {
      throw new TypeError(`Plaintext collaboration upstream returned encrypted arguments for '${binding.name}'`);
    }
    return {
      ...rewritten,
      ...(rewritten.namespace !== undefined ? { namespace: targetNamespace } : {}),
      ...(rewritten.type === 'function_call' ? { namespace: targetNamespace, name: binding.name } : {}),
    };
  };

  return (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => {
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      const item = event.item.type === 'function_call'
        ? (bind(event.item as unknown as Record<string, unknown>, event.output_index) as unknown as OpenAIResponsesOutputItemEx)
        : event.item;
      return { ...event, item: clientItem(item, targetNamespace, names) };
    }
    if (event.type === 'response.function_call_arguments.delta' || event.type === 'response.function_call_arguments.done') {
      const record = event as unknown as Record<string, unknown>;
      const bound = bind(record, event.output_index);
      const identity = bindings.get(`id:${event.item_id}`) ?? bindings.get(`index:${event.output_index}`);
      if (identity?.namespace !== targetNamespace) return event;
      return {
        ...bound,
        ...(bound.namespace !== undefined ? { namespace: CLIENT_NAMESPACE } : {}),
        ...(event.type === 'response.function_call_arguments.done'
          && identity.name !== undefined
          && MESSAGE_ACTIONS.has(identity.name)
          ? { encrypted_function_args: [] }
          : {}),
      } as unknown as OpenAIResponsesStreamEventEx;
    }
    if (
      event.type === 'response.queued'
      || event.type === 'response.created'
      || event.type === 'response.in_progress'
      || event.type === 'response.completed'
      || event.type === 'response.incomplete'
      || event.type === 'response.failed'
    ) {
      const response = {
        ...event.response,
        output: event.response.output.map((item, index) => (item.type === 'function_call'
          ? (bind(item as unknown as Record<string, unknown>, index) as unknown as OpenAIResponsesOutputItemEx)
          : item)),
      };
      return { ...event, response: clientResponse(response, targetNamespace, names) };
    }
    return event;
  };
};

export type CollaborationShimPayloadRewrite =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'error'; readonly error: ProtocolError }
  | {
    readonly kind: 'rewritten';
    readonly payload: CanonicalOpenAIResponsesPayload;
    readonly targetNamespace: string;
    readonly names: ReadonlySet<string>;
  };

export const rewriteCollaborationShimPayload = (
  payload: CanonicalOpenAIResponsesPayload,
  model: Pick<UpstreamModel, 'enabledFlags'>,
): CollaborationShimPayloadRewrite => {
  if (!hasFlag(model, 'openai-responses-collaboration-shim')) {
    return { kind: 'unchanged' };
  }
  if (!hasCollaborationNamespace(payload)) {
    return { kind: 'unchanged' };
  }

  const toolLists = toolInventories(payload);
  const names = new Set<string>();
  const flatNames = new Set<string>();
  for (const tools of toolLists) {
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
  const projectedInput: CanonicalOpenAIResponsesInputItem[] = [];
  for (const item of payload.input) {
    const projected = projectRequestItem(item, targetNamespace, names, flatNames);
    if (!projected.ok) {
      return {
        kind: 'error',
        error: openaiResponsesInputProtocolError({
          message: projected.message,
          param: 'input',
          code: 'encrypted_collaboration_history_unsupported',
        }),
      };
    }
    projectedInput.push(projected.item);
  }

  const { tools, tool_choice: toolChoice } = payload;
  const rewrittenPayload: CanonicalOpenAIResponsesPayload = {
    ...payload,
    ...(tools == null ? {} : { tools: rewriteTools(tools, CLIENT_NAMESPACE, targetNamespace) }),
    ...(toolChoice === undefined
      ? {}
      : { tool_choice: rewriteToolChoice(toolChoice, CLIENT_NAMESPACE, targetNamespace, names, flatNames) }),
    input: projectedInput,
  };

  return { kind: 'rewritten', payload: rewrittenPayload, targetNamespace, names };
};

export const restoreCollaborationCompactionOutput = (
  result: OpenAIResponsesCompactionResultEx,
  targetNamespace: string,
  names: ReadonlySet<string>,
): OpenAIResponsesCompactionResultEx => {
  if (!Array.isArray(result.output)) return result;
  let changed = false;
  const output = result.output.map(item => {
    const restored = clientItem(item as OpenAIResponsesOutputItemEx, targetNamespace, names);
    if (restored !== item) changed = true;
    return restored;
  });
  return changed ? { ...result, output } : result;
};

// Rewrites the reserved `collaboration` namespace to an ordinary upstream
// namespace for plaintext execution and restores client identities on egress.
// Encrypted collaboration history rejects fail-closed on ingress with a
// failover-eligible 400 error so failover can try a non-shimmed candidate or
// return HTTP 400 when all candidates reject.
// https://github.com/openai/codex/blob/c4f42d161ae44a8d696ee9fb595709661979d187/codex-rs/core/src/tools/router.rs#L31-L55
export const collaborationShimStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:collaboration-shim',
  needs: {
    model: required,
    payload: required,
  },
  through: {
    request: {
      provides: {
        payload: required,
      },
    },
    response: {
      needs: {
        outcome: required,
      },
      provides: {
        outcome: required,
      },
    },
  },
  returns: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const rewritten = rewriteCollaborationShimPayload(facts.payload, facts.model);
    if (rewritten.kind === 'unchanged') return await scope.next(facts);
    if (rewritten.kind === 'error') {
      return {
        http: null,
        outcome: { kind: 'error', error: rewritten.error },
      };
    }

    const answer = await scope.next({
      ...facts,
      payload: rewritten.payload,
    });
    if (answer.outcome.kind !== 'stream') return answer;

    const restoreEvent = createClientEventRestorer(rewritten.targetNamespace, rewritten.names);
    const wrappedStream = transformStream(scope, answer.outcome.stream, reader =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
        try {
          for await (const item of reader) {
            if (!item.ok) {
              yield item;
              while (!(await reader.next()).done) {
                // Drain to native EOF so egress metering/performance settle cleanly.
              }
              return;
            }
            const restored = restoreEvent(item.value);
            yield restored === item.value ? item : ok(restored);
          }
        } finally {
          reader.discard();
        }
      })());

    return {
      ...answer,
      outcome: streamOutcome(wrappedStream),
    };
  },
});
