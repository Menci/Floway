export const customWebEn = {
  kind: {
    label: 'Custom',
    description: 'OpenAI- or Anthropic-compatible endpoint',
  },
  editor: {
    fields: {
      fetchModels: 'Fetch upstream models',
      fetchModelsAuthStyle: 'Model catalog authentication',
      catalogPath: 'Catalog path',
      defaultEndpoints: 'Default LLM endpoints',
      pathOverrides: 'Path overrides',
      openaiResponsesRetention: 'OpenAI Responses retention',
    },
    auth: {
      bearer: 'Bearer Auth',
    },
    pathOverridesHint: 'Leave an entry blank to use its default /v1 path.',
    openaiResponsesRetentionHint: 'How long this upstream retains stored OpenAI Responses items for `previous_response_id` chaining. Leave disabled if the upstream does not retain responses.',
    openaiResponsesRetentionOff: 'Disabled',
    headers: {
      title: 'Upstream request headers',
      description: 'Each rule decides what one header carries to this upstream. Passthrough forwards the client’s value and is the only behavior that needs the client to send the header; an empty or typed value is written on every request.',
      key: 'Header name',
      value: 'Behavior or value',
      row: 'Header rule {{number, number}}',
      keyForRow: 'Header name for rule {{number, number}}',
      valueForRow: 'Behavior or value for rule {{number, number}}',
      remove: 'Remove header rule {{number, number}}',
      passthrough: '(passthrough)',
      empty: '(empty)',
      validation: {
        invalidName: 'Enter a valid HTTP header name.',
        duplicatePassthrough: 'A header name can pass the client value through only once.',
        anthropicMessagesOwned: 'The Anthropic Messages protocol manages this header.',
        transportOwned: 'Floway’s HTTP transport manages this header.',
        invalidValue: 'Enter a valid HTTP header value without control characters.',
      },
    },
  },
} as const;
