import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';

// A name found only in an earlier tool inventory needs an explicit namespace.
// https://github.com/github/copilot-cli/issues/5400
export const openAIResponsesUnresolvedNamespaces = (
  payload: Pick<CanonicalOpenAIResponsesPayload, 'tools' | 'input'>,
): CanonicalOpenAIResponsesInputItem[] => {
  const defaultNames = new Set(
    payload.tools?.flatMap(tool =>
      tool.type === 'function' || tool.type === 'custom' ? [tool.name] : []),
  );
  const namespacedNames = new Set<string>();
  let changed = false;
  const input = payload.input.map(item => {
    if (item.type === 'additional_tools' || item.type === 'tool_search_output') {
      for (const tool of item.tools) {
        if (tool.type === 'function' || tool.type === 'custom') defaultNames.add(tool.name);
        if (tool.type === 'namespace') {
          for (const member of tool.tools) namespacedNames.add(member.name);
        }
      }
    }
    if (
      item.type === 'function_call'
      && item.namespace === undefined
      && namespacedNames.has(item.name)
      && !defaultNames.has(item.name)
    ) {
      changed = true;
      return { ...item, namespace: null };
    }
    return item;
  });
  return changed ? input : payload.input;
};
