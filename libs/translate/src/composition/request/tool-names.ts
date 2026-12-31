import type { IRInputCustomToolCallItem, IRInputFunctionCallItem, IRInputRequestHeader, IRInputTool, IRInputToolChoice, IRInputToolSelector, IRInputTurn } from '../../ir/input/types.ts';
import { TranslateInputException } from '../../shared/input-error.ts';
import { envelopeRootToolSchemas } from '../../shared/tool-schema-envelope.ts';
import type { RestoredAssistantTurn } from '../reading.ts';
import { assignCallIds, type AssignCallIdsOptions, type IRInputTurnWithCallIds, type PendingCall } from './call-ids.ts';

/** Records allocated custom-call names and their original identities for the target event reader. */
export interface ToolNameContext {
  readonly customToolNames: ReadonlySet<string>;
  readonly originalToolNames: ReadonlyMap<string, Pick<IRInputToolSelector, 'namespace' | 'name'>>;
}

export interface FlatToolTargetContext extends ToolNameContext {
  readonly envelopedFunctionToolNames: ReadonlySet<string>;
}

/**
 * Shared flat-tool target request preparation: assigns missing call IDs, flattens
 * grouped/colliding callable names, and envelopes root combinator schemas while
 * keeping the reader's restoration context synchronized with the wire request.
 */
export const prepareFlatToolTarget = <Restored, Call extends PendingCall = PendingCall>(
  request: IRInputRequestHeader,
  turns: readonly (IRInputTurn | RestoredAssistantTurn<Restored>)[],
  restoredCalls: (piece: RestoredAssistantTurn<Restored>) => readonly Call[],
  options?: AssignCallIdsOptions<Call>,
): {
  readonly request: IRInputRequestHeader;
  readonly turns: readonly (IRInputTurnWithCallIds | RestoredAssistantTurn<Restored>)[];
  readonly context: FlatToolTargetContext;
} => {
  const assigned = assignCallIds(turns, restoredCalls, options);
  const flattened = allocateToolNames(request, assigned);
  const enveloped = envelopeRootToolSchemas(flattened.request, flattened.turns);
  return {
    request: enveloped.request,
    turns: enveloped.turns,
    context: { ...flattened.context, envelopedFunctionToolNames: enveloped.names },
  };
};

const customNamesOf = (request: IRInputRequestHeader): ReadonlySet<string> =>
  new Set((request.tools ?? [])
    .flatMap(tool => tool.type === 'custom' ? [tool.name] : []));

const callableKey = ({ type, namespace, name }: IRInputToolSelector): string => JSON.stringify([type, namespace, name]);

const callSelector = (item: IRInputFunctionCallItem | IRInputCustomToolCallItem): IRInputToolSelector => ({
  type: item.type === 'function_call' ? 'function' : 'custom',
  name: item.name,
  ...(item.namespace === undefined ? {} : { namespace: item.namespace }),
});

/**
 * States this target's request and conversation with wireNames callable names.
 *
 * Declarations and historical calls share one allocation keyed by kind, group,
 * and name. Bare names stay unchanged unless two callable kinds share one. The
 * grouping itself is dropped, because this wire has nowhere to state it. What the
 * returned context carries is what the same spelling decided: which
 * declarations were freeform, and which identity each allocated name came from.
 */
export const allocateToolNames = <Restored>(
  request: IRInputRequestHeader,
  inputTurns: readonly (IRInputTurnWithCallIds | RestoredAssistantTurn<Restored>)[],
): { readonly request: IRInputRequestHeader; readonly turns: readonly (IRInputTurnWithCallIds | RestoredAssistantTurn<Restored>)[]; readonly context: ToolNameContext } => {
  const declared = new Set<string>();
  for (const tool of request.tools ?? []) {
    const key = callableKey(tool);
    // One identity allocates one name, and these wires reject a repeated declaration name.
    if (declared.has(key)) throw new TranslateInputException(`Cannot translate repeated declarations of tool '${tool.name}'.`);
    declared.add(key);
  }
  const callables = [
    ...(request.tools ?? []),
    ...inputTurns.flatMap(turn => turn.kind === 'restored' ? [] : turn.items.flatMap(item =>
      item.type === 'function_call' || item.type === 'custom_tool_call' ? [callSelector(item)] : [])),
  ];
  const reserved = new Set(callables.flatMap(callable => callable.namespace === undefined ? [callable.name] : []));
  const wireNames = assignToolNames(callables, reserved);
  const originalToolNames = new Map<string, Pick<IRInputToolSelector, 'namespace' | 'name'>>();
  for (const callable of callables) {
    const wireName = wireNames.get(callableKey(callable))!;
    if (callable.namespace !== undefined || wireName !== callable.name) {
      originalToolNames.set(wireName, { name: callable.name, ...(callable.namespace === undefined ? {} : { namespace: callable.namespace }) });
    }
  }

  const wireNameOf = (callable: IRInputToolSelector): string => {
    const wireName = wireNames.get(callableKey(callable));
    if (wireName !== undefined) return wireName;
    if (callable.namespace === undefined) return callable.name;
    throw new TranslateInputException(`Cannot translate a selector for undeclared grouped tool '${callable.namespace}.${callable.name}'.`);
  };
  const allocateChoiceNames = (choice: IRInputToolChoice): IRInputToolChoice => {
    if (typeof choice === 'string') return choice;
    if (choice.type === 'allowed_tools') return { ...choice, tools: choice.tools.map(allocateSelectorName) };
    return allocateSelectorName(choice);
  };
  const allocateSelectorName = (selection: IRInputToolSelector): IRInputToolSelector => {
    const { namespace: _namespace, ...rest } = selection;
    return { ...rest, name: wireNameOf(selection) };
  };
  const toolChoice = request.tool_choice === undefined ? undefined : allocateChoiceNames(request.tool_choice);
  const allocateDeclarationName = (tool: IRInputTool): IRInputTool => {
    const { namespace: _namespace, ...rest } = tool;
    return { ...rest, name: wireNameOf(tool) };
  };
  const allocatedRequest: IRInputRequestHeader = {
    ...request,
    ...(request.tools === undefined ? {} : { tools: request.tools.map(allocateDeclarationName) }),
    ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
  };
  return {
    request: allocatedRequest,
    context: { customToolNames: customNamesOf(allocatedRequest), originalToolNames },
    turns: inputTurns.map((turn): IRInputTurnWithCallIds | RestoredAssistantTurn<Restored> => {
      if (turn.kind === 'restored') return turn;
      if (turn.kind === 'assistant') {
        return {
          kind: 'assistant',
          items: turn.items.map(item => item.type === 'function_call' || item.type === 'custom_tool_call'
            ? { ...item, name: wireNameOf(callSelector(item)) }
            : item),
        };
      }
      return turn;
    }),
  };
};

/**
 * Assigns names independently of tool choice. Both callable kinds share one flat
 * tool namespace on these targets (and targets without native custom tools lower
 * them to functions), so even ungrouped names may need a suffix.
 * Original bare names are reserved before allocation to keep aliases from
 * taking a later declaration's own name.
 *
 * Grouped names are limited to Chat's 64 ASCII characters; collision suffixes
 * follow allocation order across the complete declarations and history.
 * https://github.com/openai/openai-node/blob/61539248cbe04665de68a71e6fd878127ae4db87/src/resources/chat/completions/completions.ts
 */
const assignToolNames = (
  callables: readonly IRInputToolSelector[],
  reserved: ReadonlySet<string>,
): Map<string, string> => {
  const taken = new Set(reserved);
  const nextSuffixes = new Map<string, number>();
  const assigned = new Map<string, string>();
  const bareNames = new Set<string>();
  for (const callable of callables) {
    const { namespace, name } = callable;
    const key = callableKey(callable);
    if (assigned.has(key)) continue;
    if (namespace === undefined && !bareNames.has(name)) {
      bareNames.add(name);
      assigned.set(key, name);
      continue;
    }
    const scope = namespace === undefined ? '' : `${namespace.slice(0, 64)}_`.slice(0, 64);
    const base = namespace === undefined ? name : `${scope}${name.slice(0, 64 - scope.length)}`.replaceAll(/[^a-zA-Z0-9_-]/g, '_');
    for (let suffix = 1; ; suffix++) {
      const ending = suffix === 1 ? '' : `_${suffix}`;
      const prefix = base.slice(0, 64 - ending.length);
      if (suffix > 1) {
        // Share cursors only when both the truncated prefix and suffix width match.
        const cursor = `${ending.length}:${prefix}`;
        const next = nextSuffixes.get(cursor);
        if (next !== undefined && next > suffix) { suffix = next - 1; continue; }
        nextSuffixes.set(cursor, suffix + 1);
      }
      const spelling = `${prefix}${ending}`;
      if (taken.has(spelling)) continue;
      taken.add(spelling);
      assigned.set(key, spelling);
      break;
    }
  }
  return assigned;
};
